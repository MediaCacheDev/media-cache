/**
 * Negative-cache policy unit tests — the arithmetic, in isolation from the
 * request path. `negative-cache.test.ts` covers the wiring.
 *
 * Design: docs/negative-caching-design.md.
 */
import { describe, it, expect } from "vitest";
import {
  DEFAULT_NEGATIVE_CACHE,
  classifyFailure,
  isFailureOnlyEntry,
  isSuppressed,
  isSweepable,
  parseServerHint,
  recordFailure,
  resolveNegativeCacheOptions,
  type NegativeCacheOptions,
} from "../negative-cache.js";
import { HttpError, SignedUrlExpiredError, createAbortError } from "../errors.js";

/** Enabled, otherwise stock — the policy every test here starts from. */
function on(overrides: Partial<NegativeCacheOptions> = {}): NegativeCacheOptions {
  return { ...DEFAULT_NEGATIVE_CACHE, enabled: true, ...overrides };
}

const NOW = 1_700_000_000_000;

describe("resolveNegativeCacheOptions", () => {
  it("is off unless asked for, at either level", () => {
    expect(resolveNegativeCacheOptions(undefined, undefined)).toBeNull();
    expect(resolveNegativeCacheOptions(undefined, {})).toBeNull();
    expect(resolveNegativeCacheOptions(undefined, { ttlSeconds: 60 })).toBeNull();
  });

  it("needs nothing but `enabled` to give the recommended policy", () => {
    // No boolean shorthand, matching `retry`: the switch is always spelled out,
    // so `negativeCache` is never a bare value someone can misread as a mode.
    expect(resolveNegativeCacheOptions(undefined, { enabled: true })).toMatchObject({
      enabled: true,
      consult: true,
      remember: true,
      backoff: "exponential",
      transport: false,
    });
  });

  it("lets a single request opt in or out", () => {
    expect(
      resolveNegativeCacheOptions({ enabled: false }, { enabled: true }),
    ).toBeNull();
    expect(
      resolveNegativeCacheOptions({ enabled: true }, undefined),
    ).not.toBeNull();
  });

  it("sparse-merges per-request fields onto the cache-level policy", () => {
    const resolved = resolveNegativeCacheOptions(
      { ttlSeconds: 5 },
      { enabled: true, ttlSeconds: 600, maxTtlSeconds: 7200, backoff: "fixed" },
    );
    expect(resolved).toMatchObject({
      ttlSeconds: 5,
      maxTtlSeconds: 7200,
      backoff: "fixed",
    });
  });

  it("merges perStatusCode by code rather than replacing the map", () => {
    const resolved = resolveNegativeCacheOptions(
      { perStatusCode: { 503: { ttlSeconds: 5 } } },
      { enabled: true, perStatusCode: { 404: { ttlSeconds: 999 }, 503: { after: 9 } } },
    );
    // 404 survives untouched, and 503 keeps the `after` it was given elsewhere.
    expect(resolved?.perStatusCode?.[404]).toEqual({ ttlSeconds: 999 });
    expect(resolved?.perStatusCode?.[503]).toEqual({ after: 9, ttlSeconds: 5 });
  });

  it("lets a request keep recording while bypassing the window", () => {
    // The "try again" escape hatch: history is still written, just not read.
    const resolved = resolveNegativeCacheOptions({ consult: false }, { enabled: true });
    expect(resolved).toMatchObject({ consult: false, remember: true });
  });
});

describe("classifyFailure", () => {
  it("reads the status off an HttpError", () => {
    expect(classifyFailure(new HttpError(404, "https://cdn.test/a.jpg"))).toEqual({
      status: 404,
      errorCode: "HTTP_ERROR",
      reason: "HTTP 404",
    });
  });

  it("recovers a status from a wrapped message", () => {
    expect(classifyFailure(new Error("HTTP 503 for x"))?.status).toBe(503);
  });

  it("declines to classify a withdrawal", () => {
    // An abort is what the caller asked for, not a statement about the asset.
    expect(classifyFailure(createAbortError())).toBeNull();
  });

  it("declines to classify a signed-URL expiry", () => {
    // It has its own one-shot recovery; remembering it would suppress the very
    // request that would have fixed it.
    expect(classifyFailure(new SignedUrlExpiredError("k"))).toBeNull();
  });

  it("reports a transport failure as status 0", () => {
    expect(classifyFailure(new TypeError("Failed to fetch"))?.status).toBe(0);
  });
});

describe("recordFailure — what is remembered", () => {
  it("remembers a 404 on the first failure", () => {
    const record = recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, on(), {
      now: NOW,
    });
    expect(record).toMatchObject({ status: 404, consecutive: 1 });
    // 5 minutes, per the recommended table.
    expect(record!.suppressUntil).toBe(NOW + 5 * 60 * 1000);
  });

  it("holds a 410 far longer than a 404", () => {
    const gone = recordFailure(undefined, classifyFailure(new HttpError(410, "u"))!, on(), {
      now: NOW,
    });
    expect(gone!.suppressUntil).toBe(NOW + 6 * 60 * 60 * 1000);
  });

  it("never remembers 401 or 403", () => {
    // Both succeed the moment credentials change, and that change is invisible
    // from here — remembering them means an app that re-authenticates stays
    // broken.
    for (const status of [401, 403]) {
      const outcome = { status, errorCode: "HTTP_ERROR", reason: `HTTP ${status}` };
      expect(recordFailure(undefined, outcome, on(), { now: NOW })).toBeNull();
    }
  });

  it("never remembers a transport failure by default", () => {
    const outcome = classifyFailure(new TypeError("Failed to fetch"))!;
    expect(recordFailure(undefined, outcome, on(), { now: NOW })).toBeNull();
    // ...but will when explicitly asked.
    expect(
      recordFailure(undefined, outcome, on({ transport: true }), { now: NOW }),
    ).toMatchObject({ status: 0 });
  });

  it("leaves an existing record alone when the new failure is not remembered", () => {
    const existing = recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, on(), {
      now: NOW,
    })!;
    const after403 = recordFailure(
      existing,
      { status: 403, errorCode: "HTTP_ERROR", reason: "HTTP 403" },
      on(),
      { now: NOW + 1000 },
    );
    // A 403 arriving after a 404 says nothing about the 404.
    expect(after403).toBeNull();
  });

  it("starts a new count when the failure changes kind", () => {
    const notFound = recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, on(), {
      now: NOW,
    })!;
    const serverError = recordFailure(
      notFound,
      classifyFailure(new HttpError(500, "u"))!,
      on(),
      { now: NOW + 1000 },
    )!;
    expect(serverError).toMatchObject({ status: 500, consecutive: 1 });
  });
});

describe("recordFailure — thresholds and escalation", () => {
  const opts = on();

  it("counts a transient failure without suppressing until the third", () => {
    let record = recordFailure(undefined, classifyFailure(new HttpError(503, "u"))!, opts, {
      now: NOW,
    })!;
    expect(record).toMatchObject({ consecutive: 1, suppressUntil: 0 });

    record = recordFailure(record, classifyFailure(new HttpError(503, "u"))!, opts, {
      now: NOW + 1000,
    })!;
    expect(record).toMatchObject({ consecutive: 2, suppressUntil: 0 });

    record = recordFailure(record, classifyFailure(new HttpError(503, "u"))!, opts, {
      now: NOW + 2000,
    })!;
    // Third strike: the base 30 s window, counted from the threshold.
    expect(record.consecutive).toBe(3);
    expect(record.suppressUntil).toBe(NOW + 2000 + 30_000);
  });

  it("doubles the window on each failure past the threshold, up to the cap", () => {
    let record = recordFailure(undefined, classifyFailure(new HttpError(500, "u"))!, opts, {
      now: NOW,
    })!;
    const windows: number[] = [];
    for (let i = 1; i <= 8; i++) {
      record = recordFailure(record, classifyFailure(new HttpError(500, "u"))!, opts, {
        now: NOW,
      })!;
      if (record.suppressUntil > 0) windows.push((record.suppressUntil - NOW) / 1000);
    }
    // Doubling from the base 30 s, then pinned at the 600 s cap rather than
    // growing to 960 and 1920.
    expect(windows).toEqual([30, 60, 120, 240, 480, 600, 600]);
  });

  it("gives the base window on first suppression however high `after` was set", () => {
    const late = on({ perStatusCode: { 404: { after: 4, ttlSeconds: 100 } } });
    let record: ReturnType<typeof recordFailure> = null;
    for (let i = 0; i < 4; i++) {
      record = recordFailure(record ?? undefined, classifyFailure(new HttpError(404, "u"))!, late, {
        now: NOW,
      });
    }
    // Escalation counts from the threshold, not from the first failure, so this
    // is 100 s and not 100 × 2³.
    expect(record!.suppressUntil).toBe(NOW + 100_000);
  });

  it("honours a fixed backoff curve", () => {
    const fixed = on({ backoff: "fixed", perStatusCode: { 500: { after: 1, ttlSeconds: 10 } } });
    let record = recordFailure(undefined, classifyFailure(new HttpError(500, "u"))!, fixed, {
      now: NOW,
    })!;
    record = recordFailure(record, classifyFailure(new HttpError(500, "u"))!, fixed, { now: NOW })!;
    expect(record.suppressUntil).toBe(NOW + 10_000);
  });

  it("keeps the whole episode's suppressed-hit count across an extension", () => {
    const first = recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, opts, {
      now: NOW,
    })!;
    first.suppressedHits = 42;
    const extended = recordFailure(first, classifyFailure(new HttpError(404, "u"))!, opts, {
      now: NOW + 1000,
    })!;
    expect(extended.suppressedHits).toBe(42);
    expect(extended.firstFailedAt).toBe(NOW);
  });
});

describe("server guidance on the error response", () => {
  it("reads Retry-After in seconds", () => {
    expect(parseServerHint(new Headers({ "Retry-After": "120" }), NOW)).toBe(120);
  });

  it("reads Retry-After as an HTTP date, clamping the past to zero", () => {
    const future = new Date(NOW + 90_000).toUTCString();
    expect(parseServerHint(new Headers({ "Retry-After": future }), NOW)).toBe(90);
    const past = new Date(NOW - 90_000).toUTCString();
    expect(parseServerHint(new Headers({ "Retry-After": past }), NOW)).toBe(0);
  });

  it("prefers Cache-Control max-age, which RFC 9111 already applies to errors", () => {
    expect(
      parseServerHint(new Headers({ "Cache-Control": "max-age=45", "Retry-After": "999" }), NOW),
    ).toBe(45);
  });

  it("reads no-store as an explicit refusal, distinct from silence", () => {
    expect(parseServerHint(new Headers({ "Cache-Control": "no-store" }), NOW)).toBeNull();
    expect(parseServerHint(new Headers(), NOW)).toBeUndefined();
  });

  it("lets the origin's window beat ours", () => {
    const record = recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, on(), {
      now: NOW,
      serverHint: 12,
    })!;
    expect(record.suppressUntil).toBe(NOW + 12_000);
  });

  it("still caps a generous origin at maxTtlSeconds", () => {
    const record = recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, on(), {
      now: NOW,
      serverHint: 99_999,
    })!;
    expect(record.suppressUntil).toBe(NOW + 60 * 60 * 1000);
  });

  it("does not remember at all when the origin says no-store", () => {
    expect(
      recordFailure(undefined, classifyFailure(new HttpError(404, "u"))!, on(), {
        now: NOW,
        serverHint: null,
      }),
    ).toBeNull();
  });

  it("ignores the origin when honorServerHeaders is off", () => {
    const record = recordFailure(
      undefined,
      classifyFailure(new HttpError(404, "u"))!,
      on({ honorServerHeaders: false }),
      { now: NOW, serverHint: 12 },
    )!;
    expect(record.suppressUntil).toBe(NOW + 5 * 60 * 1000);
  });
});

describe("window and retention arithmetic", () => {
  const record = {
    status: 404,
    errorCode: "HTTP_ERROR",
    reason: "HTTP 404",
    firstFailedAt: NOW,
    lastFailedAt: NOW,
    consecutive: 1,
    suppressUntil: NOW + 60_000,
    suppressedHits: 0,
  };

  it("suppresses inside the window and not outside it", () => {
    expect(isSuppressed(undefined, NOW)).toBe(false);
    expect(isSuppressed(record, NOW + 59_999)).toBe(true);
    expect(isSuppressed(record, NOW + 60_000)).toBe(false);
  });

  it("does not suppress a record that is only counting", () => {
    expect(isSuppressed({ ...record, suppressUntil: 0 }, NOW)).toBe(false);
  });

  it("retains an expired record past its window before sweeping it", () => {
    const opts = on({ retainAfterExpirySeconds: 3600 });
    // Dropping it the moment the window lapses would reset `consecutive` and
    // hand a chronically dead asset its full request budget back.
    expect(isSweepable(record, opts, NOW + 60_001)).toBe(false);
    expect(isSweepable(record, opts, NOW + 60_000 + 3_600_000)).toBe(true);
  });

  it("dates a counting-only record from its last failure", () => {
    const opts = on({ retainAfterExpirySeconds: 10 });
    const counting = { ...record, suppressUntil: 0 };
    expect(isSweepable(counting, opts, NOW + 9_000)).toBe(false);
    expect(isSweepable(counting, opts, NOW + 10_000)).toBe(true);
  });
});

describe("isFailureOnlyEntry", () => {
  const failure = {
    status: 404,
    errorCode: "HTTP_ERROR",
    reason: "HTTP 404",
    firstFailedAt: NOW,
    lastFailedAt: NOW,
    consecutive: 1,
    suppressUntil: NOW + 1000,
    suppressedHits: 0,
  };

  it("identifies a row that holds a failure and nothing else", () => {
    expect(isFailureOnlyEntry({ failure, complete: false, size: 0 })).toBe(true);
  });

  it("excludes a row with bytes, however it got them", () => {
    // A cached image whose revalidation now 500s: the bytes must stay servable.
    expect(isFailureOnlyEntry({ failure, complete: true, size: 1024 })).toBe(false);
    expect(isFailureOnlyEntry({ failure, complete: false, size: 1024 })).toBe(false);
  });

  it("excludes a bytes-less row with no failure", () => {
    // An interrupted download's provisional stub is the other kind of empty row.
    expect(isFailureOnlyEntry({ complete: false, size: 0 })).toBe(false);
  });
});
