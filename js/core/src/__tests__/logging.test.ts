import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createConsoleLogger,
  createLog,
  createRecordingLogger,
  createRedactor,
  DEFAULT_LOG_LEVEL,
  LOG_LEVEL_ENV_VAR,
  noopLogger,
  parseLogLevel,
  redactHeaders,
  redactUrl,
  relativizePath,
  resolveLogLevel,
  silentLog,
} from "../logging/index.js";
import type { Logger } from "../logging/index.js";

/** The override is read from the ambient environment, so tests must leave it clean. */
function clearOverride(): void {
  delete process.env[LOG_LEVEL_ENV_VAR];
  try {
    localStorage.removeItem(LOG_LEVEL_ENV_VAR);
  } catch {
    // No localStorage in this environment; nothing to clear.
  }
}

/**
 * This suite runs in the Node environment, which has no `localStorage`, so the
 * browser fallback path is exercised with a stub rather than jsdom.
 */
function stubLocalStorage(getItem: (cacheKey: string) => string | null): void {
  vi.stubGlobal("localStorage", { getItem, setItem: () => {}, removeItem: () => {} });
}

beforeEach(clearOverride);
afterEach(() => {
  clearOverride();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("level gating", () => {
  it("emits at and above the configured level, and drops below it", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "warn" });

    log.trace("download.progress");
    log.debug("cache.hit");
    log.info("index.loaded");
    log.warn("download.retry");
    log.error("download.failed");

    expect(sink.events()).toEqual(["download.retry", "download.failed"]);
  });

  it("silent emits nothing at all", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "silent" });

    log.error("download.failed");
    log.warn("download.retry");

    expect(sink.records).toHaveLength(0);
  });

  it("trace emits everything", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "trace" });

    log.trace("download.progress");
    log.error("download.failed");

    expect(sink.events()).toEqual(["download.progress", "download.failed"]);
  });

  it("defaults to warn when no level is configured", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink });

    log.info("index.loaded");
    log.warn("download.retry");

    expect(DEFAULT_LOG_LEVEL).toBe("warn");
    expect(sink.events()).toEqual(["download.retry"]);
  });

  it("enabled() answers without touching the sink", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "info" });

    expect(log.enabled("trace")).toBe(false);
    expect(log.enabled("debug")).toBe(false);
    expect(log.enabled("info")).toBe(true);
    expect(log.enabled("error")).toBe(true);
    expect(sink.records).toHaveLength(0);
  });

  it("passes level, event and context through to the sink unchanged", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "debug" });

    log.debug("cache.hit", { cacheKey: "k", durationMs: 12, bytes: 2048 });

    expect(sink.records[0]).toEqual({
      level: "debug",
      event: "cache.hit",
      context: { cacheKey: "k", durationMs: 12, bytes: 2048 },
    });
  });
});

describe("environment override", () => {
  it("wins over the configured level", () => {
    process.env[LOG_LEVEL_ENV_VAR] = "trace";
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "error" });

    log.trace("download.progress");

    expect(sink.events()).toEqual(["download.progress"]);
  });

  it("can also quieten a chatty configuration", () => {
    process.env[LOG_LEVEL_ENV_VAR] = "error";
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "trace" });

    log.debug("cache.hit");
    log.error("download.failed");

    expect(sink.events()).toEqual(["download.failed"]);
  });

  it("ignores an unparseable value rather than silencing everything", () => {
    process.env[LOG_LEVEL_ENV_VAR] = "loud";

    expect(resolveLogLevel("debug")).toBe("debug");
  });

  it("is case- and whitespace-insensitive", () => {
    process.env[LOG_LEVEL_ENV_VAR] = "  WARN ";

    expect(resolveLogLevel("error")).toBe("warn");
  });

  it("is re-read per resolution rather than memoised", () => {
    // The previous implementation cached this in module state on first use, which
    // made it unsettable from tests and load-order dependent (defect D2).
    process.env[LOG_LEVEL_ENV_VAR] = "debug";
    expect(resolveLogLevel("error")).toBe("debug");

    process.env[LOG_LEVEL_ENV_VAR] = "info";
    expect(resolveLogLevel("error")).toBe("info");

    clearOverride();
    expect(resolveLogLevel("error")).toBe("error");
  });

  it("falls back to localStorage when no env var is set", () => {
    const getItem = vi.fn().mockReturnValue("trace");
    stubLocalStorage(getItem);

    expect(resolveLogLevel("warn")).toBe("trace");
    expect(getItem).toHaveBeenCalledWith(LOG_LEVEL_ENV_VAR);
  });

  it("prefers the env var over localStorage", () => {
    process.env[LOG_LEVEL_ENV_VAR] = "error";
    stubLocalStorage(() => "trace");

    expect(resolveLogLevel("warn")).toBe("error");
  });

  it("survives a localStorage that throws", () => {
    stubLocalStorage(() => {
      throw new Error("blocked by CSP");
    });

    expect(resolveLogLevel("info")).toBe("info");
  });
});

describe("parseLogLevel", () => {
  it("accepts every level name", () => {
    for (const level of ["trace", "debug", "info", "warn", "error", "silent"] as const) {
      expect(parseLogLevel(level)).toBe(level);
    }
  });

  it("rejects anything else", () => {
    expect(parseLogLevel("verbose")).toBeUndefined();
    expect(parseLogLevel("")).toBeUndefined();
    expect(parseLogLevel(30)).toBeUndefined();
    expect(parseLogLevel(undefined)).toBeUndefined();
    expect(parseLogLevel(null)).toBeUndefined();
  });
});

describe("redactUrl", () => {
  it("strips the query string but keeps host and path", () => {
    expect(redactUrl("https://cdn.x.com/v/a.mp4?X-Amz-Signature=deadbeef&X-Amz-Expires=900")).toBe(
      "https://cdn.x.com/v/a.mp4?…",
    );
  });

  it("leaves a URL without a query untouched", () => {
    expect(redactUrl("https://cdn.x.com/v/a.mp4")).toBe("https://cdn.x.com/v/a.mp4");
  });

  it("strips credentials from userinfo", () => {
    expect(redactUrl("https://user:secret@cdn.x.com/a.mp4")).toBe("https://cdn.x.com/a.mp4");
  });

  it("keeps the port, which is useful and not sensitive", () => {
    expect(redactUrl("http://localhost:4567/fixtures/a.mp4?token=1")).toBe("http://localhost:4567/fixtures/a.mp4?…");
  });

  it("drops the fragment along with the query", () => {
    expect(redactUrl("https://cdn.x.com/a.mp4?sig=1#t=30")).toBe("https://cdn.x.com/a.mp4?…");
  });

  it("still strips a query from an unparseable value", () => {
    expect(redactUrl("/relative/path.mp4?sig=abc")).toBe("/relative/path.mp4?…");
    expect(redactUrl("not a url at all")).toBe("not a url at all");
  });

  it("handles the signed-URL shapes we actually see", () => {
    const cloudfront = "https://d1.cloudfront.net/v.m3u8?Policy=eyJ&Signature=Xy&Key-Pair-Id=APK";
    const gcs = "https://storage.googleapis.com/b/o.mp4?X-Goog-Signature=abc";
    for (const url of [cloudfront, gcs]) {
      const redacted = redactUrl(url);
      expect(redacted).not.toMatch(/Signature|Policy/i);
      expect(redacted.endsWith("?…")).toBe(true);
    }
  });
});

describe("createRedactor", () => {
  it("redacts url and any field ending in url", () => {
    const redact = createRedactor(true);

    const out = redact({ url: "https://x.com/a?sig=1", manifestUrl: "https://x.com/m.m3u8?sig=2", baseURL: "https://x.com/?k=1" });

    expect(out).toEqual({
      url: "https://x.com/a?…",
      manifestUrl: "https://x.com/m.m3u8?…",
      baseURL: "https://x.com/?…",
    });
  });

  it("redacts a signed url used as a cache key", () => {
    const redact = createRedactor(true);

    // The default cache key is the request URL, so a name-based rule alone
    // would leak the signature on the first signed request.
    const out = redact({ cacheKey: "https://x.com/a.mp4?X-Amz-Signature=deadbeef" });

    expect(out).toEqual({ cacheKey: "https://x.com/a.mp4?…" });
  });

  it("leaves non-url fields alone, including similarly named ones", () => {
    const redact = createRedactor(true);

    const out = redact({ cacheKey: "video?id=1", reason: "http-503", curler: "not-a-url-field" });

    expect(out).toEqual({ cacheKey: "video?id=1", reason: "http-503", curler: "not-a-url-field" });
  });

  it("does not mutate the caller's context", () => {
    const redact = createRedactor(true);
    const context = { url: "https://x.com/a?sig=1" };

    redact(context);

    expect(context.url).toBe("https://x.com/a?sig=1");
  });

  it("returns the original object when there is nothing to redact", () => {
    const redact = createRedactor(true);
    const context = { cacheKey: "k", bytes: 1 };

    expect(redact(context)).toBe(context);
  });

  it("masks sensitive headers and keeps the rest", () => {
    expect(redactHeaders({ Authorization: "Bearer abc", Cookie: "s=1", Range: "bytes=0-99" })).toEqual({
      Authorization: "[redacted]",
      Cookie: "[redacted]",
      Range: "bytes=0-99",
    });
  });

  it("passes everything through when disabled", () => {
    const redact = createRedactor(false);
    const context = { url: "https://x.com/a?sig=1" };

    expect(redact(context)).toBe(context);
  });

  it("handles an absent context", () => {
    expect(createRedactor(true)(undefined)).toBeUndefined();
  });
});

describe("redaction through the log", () => {
  it("redacts before the sink is called, so a third-party sink cannot bypass it", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "debug" });

    log.debug("download.start", { cacheKey: "k", url: "https://cdn.x.com/a.mp4?X-Amz-Signature=secret" });

    expect(sink.first("download.start")?.context?.url).toBe("https://cdn.x.com/a.mp4?…");
  });

  it("honours redactUrls: false for local debugging", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "debug", redactUrls: false });

    log.debug("download.start", { url: "https://cdn.x.com/a.mp4?sig=secret" });

    expect(sink.first("download.start")?.context?.url).toBe("https://cdn.x.com/a.mp4?sig=secret");
  });
});

describe("relativizePath", () => {
  it("drops the cache root, so usernames and container UUIDs stay out", () => {
    expect(relativizePath("/Users/x/Library/Caches/mc/ab/cd.bin", "/Users/x/Library/Caches/mc")).toBe("ab/cd.bin");
  });

  it("leaves a path outside the root untouched", () => {
    expect(relativizePath("/tmp/other.bin", "/var/cache")).toBe("/tmp/other.bin");
  });

  it("is a no-op without a base path", () => {
    expect(relativizePath("/tmp/a.bin")).toBe("/tmp/a.bin");
  });
});

describe("child logs", () => {
  it("merges bound defaults into every record", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "debug", defaults: { cacheId: "c1" } });
    const session = log.child({ sessionId: "s1" });

    session.debug("video.window_extended", { fromBytes: 0 });

    expect(sink.first("video.window_extended")?.context).toEqual({ cacheId: "c1", sessionId: "s1", fromBytes: 0 });
  });

  it("lets call-site context win over bound defaults", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "debug", defaults: { cacheKey: "bound" } });

    log.debug("cache.hit", { cacheKey: "explicit" });

    expect(sink.first("cache.hit")?.context?.cacheKey).toBe("explicit");
  });

  it("shares the parent's level and sink", () => {
    const sink = createRecordingLogger();
    const child = createLog({ sink, level: "warn" }).child({ cacheId: "c1" });

    child.debug("cache.hit");
    child.warn("download.retry");

    expect(child.enabled("debug")).toBe(false);
    expect(sink.events()).toEqual(["download.retry"]);
  });

  it("nests, accumulating defaults", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "debug" }).child({ cacheId: "c1" }).child({ sessionId: "s1" });

    log.debug("cache.hit");

    expect(sink.first("cache.hit")?.context).toEqual({ cacheId: "c1", sessionId: "s1" });
  });
});

describe("sink safety", () => {
  it("contains a throwing sink instead of failing the caller", () => {
    vi.spyOn(console, "error").mockImplementation(() => {}); // silence the one-time report
    const thrower: Logger = {
      log() {
        throw new Error("sink is broken");
      },
    };
    const log = createLog({ sink: thrower, level: "debug" });

    expect(() => log.debug("cache.hit")).not.toThrow();
    expect(() => log.error("download.failed")).not.toThrow();
  });

  it("reports the failure once, not on every record", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    const thrower: Logger = {
      log() {
        throw new Error("sink is broken");
      },
    };
    const log = createLog({ sink: thrower, level: "debug" });

    log.debug("cache.hit");
    log.debug("cache.miss");
    log.debug("cache.stored");

    expect(consoleError).toHaveBeenCalledTimes(1);
  });

  it("does not call the sink at all below the threshold, so a broken sink is inert when quiet", () => {
    const log = createLog({
      sink: {
        log() {
          throw new Error("should never run");
        },
      },
      level: "error",
    });

    expect(() => log.debug("cache.hit")).not.toThrow();
  });
});

describe("reference sinks", () => {
  it("noopLogger discards everything", () => {
    const log = createLog({ sink: noopLogger, level: "trace" });

    expect(() => log.trace("download.progress", { bytes: 1 })).not.toThrow();
  });

  it("console sink routes each level to the matching console method", () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const info = vi.spyOn(console, "info").mockImplementation(() => {});
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = createLog({ sink: createConsoleLogger(), level: "trace" });

    log.trace("download.progress");
    log.debug("cache.hit");
    log.info("index.loaded");
    log.warn("download.retry");
    log.error("download.failed");

    expect(debug).toHaveBeenCalledTimes(2); // trace and debug both go to verbose
    expect(info).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it("console sink prints the event name and hands the context over as an object", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = createLog({ sink: createConsoleLogger(), level: "warn" });

    log.warn("download.retry", { attempt: 1, delayMs: 500 });

    expect(warn).toHaveBeenCalledWith("[MediaCache] download.retry", { attempt: 1, delayMs: 500 });
  });

  it("console sink appends context.message when one is present", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const log = createLog({ sink: createConsoleLogger(), level: "warn" });

    log.warn("storage.corrupt", { message: "index reset", reason: "bad-json" });

    expect(warn.mock.calls[0][0]).toBe("[MediaCache] storage.corrupt - index reset");
  });

  it("console sink honours a custom prefix", () => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const log = createLog({ sink: createConsoleLogger({ prefix: "[mc]" }), level: "error" });

    log.error("download.failed");

    expect(error).toHaveBeenCalledWith("[mc] download.failed");
  });
});

describe("silentLog", () => {
  it("emits nothing and reports nothing as enabled", () => {
    expect(silentLog.enabled("error")).toBe(false);
    expect(() => silentLog.error("download.failed", { bytes: 1 })).not.toThrow();
  });

  it("children are silent too", () => {
    expect(silentLog.child({ cacheId: "c1" }).enabled("error")).toBe(false);
  });
});

describe("recording logger", () => {
  it("exposes records, events, lookups and a reset", () => {
    const sink = createRecordingLogger();
    const log = createLog({ sink, level: "trace" });

    log.debug("cache.hit", { cacheKey: "a" });
    log.debug("cache.hit", { cacheKey: "b" });
    log.warn("download.retry", { attempt: 1 });

    expect(sink.events()).toEqual(["cache.hit", "cache.hit", "download.retry"]);
    expect(sink.ofEvent("cache.hit")).toHaveLength(2);
    expect(sink.first("cache.hit")?.context?.cacheKey).toBe("a");
    expect(sink.first("nothing.here")).toBeUndefined();

    sink.clear();
    expect(sink.records).toHaveLength(0);
  });
});
