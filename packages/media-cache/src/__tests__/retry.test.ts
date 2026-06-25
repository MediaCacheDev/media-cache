import { describe, it, expect, vi } from "vitest";
import {
  withRetry,
  computeDelay,
  resolveRetryOptions,
  isTransportLike,
  type RetryOptions,
} from "../retry.js";
import {
  HttpError,
  SignedUrlExpiredError,
  AbortedError,
  NetworkTimeoutError,
  OfflineError,
} from "../errors.js";

/** Build a deterministic (no-jitter) RetryOptions for predictable math. */
function opts(overrides: Partial<RetryOptions> = {}): RetryOptions {
  return {
    enabled: true,
    maxRetries: 3,
    backoff: "exponential",
    backoffDelay: 1000,
    maxBackoffDelay: 60_000,
    backoffJitter: 0,
    retryOnReconnect: false,
    reconnectWaitMs: -1,
    maxReconnectRetries: -1,
    ...overrides,
  };
}

describe("computeDelay", () => {
  it("fixed backoff returns constant delay", () => {
    const o = opts({ backoff: "fixed", backoffDelay: 1000 });
    expect(computeDelay(0, o)).toBe(1000);
    expect(computeDelay(1, o)).toBe(1000);
    expect(computeDelay(2, o)).toBe(1000);
  });

  it("linear backoff scales linearly", () => {
    const o = opts({ backoff: "linear", backoffDelay: 500 });
    expect(computeDelay(0, o)).toBe(500);
    expect(computeDelay(1, o)).toBe(1000);
    expect(computeDelay(2, o)).toBe(1500);
  });

  it("exponential backoff doubles each attempt", () => {
    const o = opts({ backoff: "exponential", backoffDelay: 100 });
    expect(computeDelay(0, o)).toBe(100);
    expect(computeDelay(1, o)).toBe(200);
    expect(computeDelay(2, o)).toBe(400);
    expect(computeDelay(3, o)).toBe(800);
  });

  it("uses per-status-code backoffMs when provided", () => {
    const o = opts({
      backoff: "exponential",
      backoffDelay: 100,
      perStatusCode: { 429: { retry: true, backoffMs: 5000 } },
    });
    expect(computeDelay(0, o, 429)).toBe(5000);
    expect(computeDelay(2, o, 429)).toBe(5000);
    expect(computeDelay(0, o, 500)).toBe(100);
  });

  it("clamps to maxBackoffDelay", () => {
    const o = opts({ backoff: "exponential", backoffDelay: 1000, maxBackoffDelay: 3000 });
    expect(computeDelay(0, o)).toBe(1000);
    expect(computeDelay(1, o)).toBe(2000);
    expect(computeDelay(2, o)).toBe(3000); // clamped
    expect(computeDelay(5, o)).toBe(3000); // clamped
  });
});

describe("resolveRetryOptions", () => {
  it("returns null when enabled is false", () => {
    expect(resolveRetryOptions(undefined, { enabled: false })).toBeNull();
    expect(resolveRetryOptions({ enabled: false }, undefined)).toBeNull();
  });

  it("applies cache-level defaults on top of library defaults", () => {
    const r = resolveRetryOptions(undefined, { maxRetries: 5, backoff: "linear" });
    expect(r).not.toBeNull();
    expect(r!.maxRetries).toBe(5);
    expect(r!.backoff).toBe("linear");
    // Inherited defaults:
    expect(r!.backoffDelay).toBe(1000);
    expect(r!.retryOnReconnect).toBe(true);
    expect(r!.reconnectWaitMs).toBe(-1);
  });

  it("item-level fields shallow-merge over cache-level", () => {
    const r = resolveRetryOptions(
      { maxRetries: 10, backoffDelay: 2000 },
      { maxRetries: 3 }
    );
    expect(r!.maxRetries).toBe(10); // item wins
    expect(r!.backoffDelay).toBe(2000); // item wins
    expect(r!.backoff).toBe("exponential"); // inherited default
  });

  it("returns defaults even with no configs (transport lane still active)", () => {
    const r = resolveRetryOptions(undefined, undefined);
    expect(r).not.toBeNull();
    expect(r!.maxRetries).toBe(0); // new default: no blind HTTP retries
    expect(r!.retryOnReconnect).toBe(true); // transport lane on
    expect(r!.maxReconnectRetries).toBe(3); // bounded transport retries
    expect(r!.reconnectWaitMs).toBe(-1); // but unbounded patience for `online`
  });

  it("item-level enabled:true overrides cache-level enabled:false", () => {
    const r = resolveRetryOptions({ enabled: true }, { enabled: false });
    expect(r).not.toBeNull();
  });

  it("merges perStatusCode maps from both levels", () => {
    const r = resolveRetryOptions(
      { perStatusCode: { 503: { retry: false } } },
      { enabled: true, perStatusCode: { 429: { retry: true, backoffMs: 2000 } } }
    );
    expect(r!.perStatusCode).toEqual({
      429: { retry: true, backoffMs: 2000 },
      503: { retry: false },
    });
  });
});

describe("withRetry (HTTP lane)", () => {
  it("succeeds on first attempt", async () => {
    const fn = vi.fn().mockResolvedValue("ok");
    const result = await withRetry(fn, opts());
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("retries retryable errors up to maxRetries and eventually succeeds", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new HttpError(500, "x"))
      .mockRejectedValueOnce(new HttpError(500, "x"))
      .mockResolvedValue("success");

    const events = vi.fn();
    const result = await withRetry(
      fn,
      opts({ backoff: "fixed", backoffDelay: 5, maxRetries: 3 }),
      undefined,
      { onEvent: events }
    );

    expect(result).toBe("success");
    expect(fn).toHaveBeenCalledTimes(3);
    // Two "scheduled" events were emitted.
    expect(events).toHaveBeenCalledTimes(2);
  });

  it("throws after exhausting retries and emits 'exhausted'", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(500, "x"));
    const events: string[] = [];
    await expect(
      withRetry(fn, opts({ backoff: "fixed", backoffDelay: 5, maxRetries: 2 }), undefined, {
        onEvent: (e) => events.push(e.kind),
      })
    ).rejects.toThrow("HTTP 500");

    expect(fn).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
    expect(events).toEqual(["scheduled", "scheduled", "exhausted"]);
  });

  it("does not retry 4xx by default", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(404, "x"));
    await expect(withRetry(fn, opts())).rejects.toThrow("HTTP 404");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("respects perStatusCode.retry=true overriding default non-retryable", async () => {
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new HttpError(403, "x"))
      .mockResolvedValue("ok");

    const result = await withRetry(
      fn,
      opts({
        backoff: "fixed",
        backoffDelay: 5,
        perStatusCode: { 403: { retry: true } },
      })
    );

    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("respects perStatusCode.retry=false overriding default retryable", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(500, "x"));
    await expect(
      withRetry(
        fn,
        opts({
          backoff: "fixed",
          backoffDelay: 5,
          perStatusCode: { 500: { retry: false } },
        })
      )
    ).rejects.toThrow("HTTP 500");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("respects perStatusCode.maxRetries", async () => {
    const fn = vi.fn().mockRejectedValue(new HttpError(429, "x"));
    await expect(
      withRetry(
        fn,
        opts({
          backoff: "fixed",
          backoffDelay: 5,
          maxRetries: 10,
          perStatusCode: { 429: { retry: true, maxRetries: 1 } },
        })
      )
    ).rejects.toThrow("HTTP 429");
    expect(fn).toHaveBeenCalledTimes(2); // 1 initial + 1 retry
  });

  it("does not retry AbortError", async () => {
    const abortError = new Error("Aborted");
    abortError.name = "AbortError";
    const fn = vi.fn().mockRejectedValue(abortError);
    await expect(withRetry(fn, opts())).rejects.toThrow("Aborted");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does not retry AbortedError", async () => {
    const fn = vi.fn().mockRejectedValue(new AbortedError());
    await expect(withRetry(fn, opts())).rejects.toThrow("Operation aborted");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("respects abort signal during delay", async () => {
    const controller = new AbortController();
    const fn = vi.fn().mockRejectedValue(new HttpError(500, "x"));

    const promise = withRetry(
      fn,
      opts({ backoff: "fixed", backoffDelay: 5000, maxRetries: 5 }),
      controller.signal
    );
    setTimeout(() => controller.abort(), 50);
    await expect(promise).rejects.toThrow();
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("does NOT auto-retry SignedUrlExpiredError — recovery is inline at the call site", async () => {
    // Signed-URL 403 recovery moved to a single, free inline re-resolution in
    // the fetch strategies. By the time the retry loop sees anything the URL is
    // already fresh, so a `SignedUrlExpiredError` (HTTP 403) flows through the
    // normal HTTP lane and is NOT retried under the default policy.
    const fn = vi.fn().mockRejectedValue(new SignedUrlExpiredError("key"));
    await expect(
      withRetry(fn, opts({ backoff: "fixed", backoffDelay: 5 }))
    ).rejects.toBeInstanceOf(SignedUrlExpiredError);
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("honors perStatusCode[403].retry for a persistent signed-URL 403", async () => {
    // If the app explicitly opts a 403 into the retry budget, the loop treats a
    // SignedUrlExpiredError (status 403) like any other retryable HTTP status.
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new SignedUrlExpiredError("key"))
      .mockResolvedValue("fresh");
    const result = await withRetry(
      fn,
      opts({
        backoff: "fixed",
        backoffDelay: 1,
        maxRetries: 2,
        perStatusCode: { 403: { retry: true } },
      })
    );
    expect(result).toBe("fresh");
    expect(fn).toHaveBeenCalledTimes(2);
  });
});

describe("withRetry (transport lane)", () => {
  it("retryOnReconnect:false skips wait-for-online but still applies bounded backoff", async () => {
    // The new contract: `retryOnReconnect: false` only controls the
    // wait-for-online step. Transport retries are still bounded by
    // `maxReconnectRetries` (default 3, here 2 for a tighter test).
    const fn = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    const events: string[] = [];
    await expect(
      withRetry(
        fn,
        opts({
          retryOnReconnect: false,
          maxReconnectRetries: 2,
          backoff: "fixed",
          backoffDelay: 1,
        }),
        undefined,
        { onEvent: (e) => events.push(e.kind) }
      )
    ).rejects.toThrow("ECONNRESET");
    // 1 initial + 2 backoff retries.
    expect(fn).toHaveBeenCalledTimes(3);
    expect(events).toEqual(["scheduled", "scheduled", "exhausted"]);
    expect(events).not.toContain("reconnectWaiting");
    expect(events).not.toContain("reconnectResumed");
  });

  it("maxReconnectRetries:0 fails fast even with retryOnReconnect:true", async () => {
    // Explicit "no transport retries" knob — the only way to disable the
    // transport lane while keeping HTTP retries on.
    const fn = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    const events: string[] = [];
    await expect(
      withRetry(
        fn,
        opts({ retryOnReconnect: true, maxReconnectRetries: 0 }),
        undefined,
        { onEvent: (e) => events.push(e.kind) }
      )
    ).rejects.toThrow("ECONNRESET");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(events).toEqual(["exhausted"]);
  });

  it("when already online, applies bounded backoff using maxReconnectRetries", async () => {
    // In Node / jsdom `navigator.onLine === true`, so the wait-for-online
    // phase is a no-op. We still sleep the backoff curve and retry up to
    // `maxReconnectRetries` — the HTTP-lane cap (`maxRetries`) is irrelevant
    // for transport-style errors.
    const fn = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNRESET"))
      .mockResolvedValue("ok");

    const events: string[] = [];
    const result = await withRetry(
      fn,
      opts({
        retryOnReconnect: true,
        maxRetries: 0, // HTTP lane explicitly off — must not bound transport retries
        maxReconnectRetries: 2,
        backoff: "fixed",
        backoffDelay: 1,
      }),
      undefined,
      { onEvent: (e) => events.push(e.kind) }
    );
    expect(result).toBe("ok");
    expect(fn).toHaveBeenCalledTimes(2);
    // Already online → no reconnectWaiting/Resumed; just one scheduled
    // backoff before the successful retry.
    expect(events).toEqual(["scheduled"]);
  });

  it("transport lane is bounded by maxReconnectRetries (not maxRetries)", async () => {
    // Regression: prior to the unified bound, `maxReconnectRetries: -1` +
    // `navigator.onLine === true` accidentally fell back to the HTTP-lane
    // `maxRetries`. The new design uses `maxReconnectRetries` for every
    // transport-lane retry decision.
    const fn = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    await expect(
      withRetry(
        fn,
        opts({
          retryOnReconnect: true,
          maxRetries: 2, // would bound at 3 attempts under the old logic
          maxReconnectRetries: 4,
          backoff: "fixed",
          backoffDelay: 1,
        })
      )
    ).rejects.toThrow("ECONNRESET");
    // 1 initial + 4 transport retries.
    expect(fn).toHaveBeenCalledTimes(5);
  });

  it("destroyedSignal interrupts reconnect waits", async () => {
    const fn = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 20);
    await expect(
      withRetry(
        fn,
        opts({ retryOnReconnect: true, maxReconnectRetries: 100 }),
        undefined,
        { destroyedSignal: controller.signal }
      )
    ).rejects.toBeDefined();
  });
});

describe("isTransportLike — classifier", () => {
  // Affirmative cases: real connectivity failures we actively want to park
  // on the transport lane (so `retryOnReconnect` + `maxReconnectRetries`
  // kick in).
  it.each([
    ["NetworkTimeoutError", new NetworkTimeoutError()],
    ["OfflineError", new OfflineError()],
    ["TypeError 'Failed to fetch' (browser)", Object.assign(new TypeError("Failed to fetch"), {})],
    [
      "TypeError 'NetworkError when attempting to fetch resource.' (Firefox)",
      new TypeError("NetworkError when attempting to fetch resource."),
    ],
    ["TypeError 'Load failed' (Safari)", new TypeError("Load failed")],
    ["Error 'Network request failed' (RN)", new Error("Network request failed")],
    ["DOMException-style NetworkError", Object.assign(new Error("x"), { name: "NetworkError" })],
    ["Error with .code = ECONNRESET", Object.assign(new Error("oops"), { code: "ECONNRESET" })],
    [
      "Error with .cause.code = ENOTFOUND (Node 18+ undici)",
      Object.assign(new Error("fetch failed"), { cause: { code: "ENOTFOUND" } }),
    ],
    ["Error with errno in message ('ECONNRESET')", new Error("ECONNRESET")],
    ["Error with errno in message ('ETIMEDOUT')", new Error("Connection ETIMEDOUT")],
  ])("classifies %s as transport", (_label, err) => {
    expect(isTransportLike(err)).toBe(true);
  });

  // Negative cases: programmer-thrown errors and HTTP-lane failures that
  // must NOT trigger the transport lane (otherwise an offline-style retry
  // loop hangs the operation indefinitely under the default policy).
  it.each([
    ["plain Error('Download failed')", new Error("Download failed")],
    ["plain Error('boom')", new Error("boom")],
    ["HttpError(500)", new HttpError(500, "https://x/y")],
    ["HttpError(404)", new HttpError(404, "https://x/y")],
    ["AbortedError", new AbortedError()],
    ["non-Error rejection (string)", "rejected" as unknown as Error],
    ["non-Error rejection (null)", null as unknown as Error],
  ])("classifies %s as NON-transport", (_label, err) => {
    expect(isTransportLike(err)).toBe(false);
  });

  it("plain Error fails fast under default maxRetries:0 (no transport hang)", async () => {
    // Regression for the 17 vitest failures before the classifier tighten:
    // a plain-Error throw must propagate immediately without waiting on
    // the transport-lane retry budget.
    const fn = vi.fn().mockRejectedValue(new Error("Download failed"));
    const t0 = Date.now();
    await expect(
      withRetry(fn, opts({ maxRetries: 0, retryOnReconnect: true, maxReconnectRetries: 3 }))
    ).rejects.toThrow("Download failed");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(Date.now() - t0).toBeLessThan(200);
  });

  it("transport-shaped error still parks on the transport lane", async () => {
    // Counter-test: tightening the classifier must NOT regress real
    // transport handling. ECONNRESET → transport → bounded retries.
    const fn = vi.fn().mockRejectedValue(new Error("ECONNRESET"));
    await expect(
      withRetry(
        fn,
        opts({
          retryOnReconnect: true,
          maxReconnectRetries: 2,
          backoff: "fixed",
          backoffDelay: 1,
        })
      )
    ).rejects.toThrow("ECONNRESET");
    expect(fn).toHaveBeenCalledTimes(3); // 1 initial + 2 transport retries
  });
});
