/**
 * Tests for the namespaced logger in log.ts, which is the pre-structured-logging
 * layer. It survives only until the ~23 module-level call sites are migrated to
 * the per-instance facade in logging/ (design doc Phase 2); the facade's own
 * tests live in logging.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  createNamespacedLogger,
  setDebugNamespaces,
  resetDebugNamespaces,
  setLogger,
  resetLogger,
  isDebugEnabled,
  formatBytes,
  shortKey,
} from "../log.js";

describe("createNamespacedLogger", () => {
  beforeEach(() => {
    resetDebugNamespaces();
    resetLogger();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDebugNamespaces();
    resetLogger();
  });

  it("debug() only outputs when namespace is enabled", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});

    setDebugNamespaces([]);
    const log = createNamespacedLogger("strategy");
    log.debug("should not appear");
    expect(debugSpy).not.toHaveBeenCalled();

    setDebugNamespaces(["strategy"]);
    log.debug("should appear");
    expect(debugSpy).toHaveBeenCalledTimes(1);
    expect(debugSpy.mock.calls[0].join(" ")).toContain("[cache:strategy]");
  });

  it("wildcard * enables all namespaces", () => {
    const debugSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    setDebugNamespaces("*");

    const log = createNamespacedLogger("anything");
    log.debug("hello");
    expect(debugSpy).toHaveBeenCalledTimes(1);
  });

  it("warn() always outputs regardless of namespace", () => {
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    setDebugNamespaces([]);

    const log = createNamespacedLogger("strategy");
    log.warn("important warning");
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy.mock.calls[0].join(" ")).toContain("[cache:strategy]");
  });

  it("error() always outputs regardless of namespace", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    setDebugNamespaces([]);

    const log = createNamespacedLogger("cache");
    log.error("something broke");
    expect(errorSpy).toHaveBeenCalledTimes(1);
    expect(errorSpy.mock.calls[0].join(" ")).toContain("[cache:cache]");
  });

  it("info() always outputs regardless of namespace", () => {
    const infoSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    setDebugNamespaces([]);

    const log = createNamespacedLogger("queue");
    log.info("queue status");
    expect(infoSpy).toHaveBeenCalledTimes(1);
    expect(infoSpy.mock.calls[0].join(" ")).toContain("[cache:queue]");
  });
});

describe("setLogger", () => {
  afterEach(() => {
    resetLogger();
    resetDebugNamespaces();
    vi.restoreAllMocks();
  });

  it("allows replacing the global logger with a custom implementation", () => {
    const custom = { debug: vi.fn(), warn: vi.fn() };
    setLogger(custom);
    setDebugNamespaces("*");

    const log = createNamespacedLogger("test");
    log.debug("hello");
    log.warn("danger");

    expect(custom.debug).toHaveBeenCalledTimes(1);
    expect(custom.warn).toHaveBeenCalledTimes(1);
  });
});

describe("isDebugEnabled", () => {
  afterEach(() => {
    resetDebugNamespaces();
  });

  it("returns false when no namespaces are enabled", () => {
    setDebugNamespaces([]);
    expect(isDebugEnabled("strategy")).toBe(false);
  });

  it("returns true when specific namespace matches", () => {
    setDebugNamespaces(["strategy", "cache"]);
    expect(isDebugEnabled("strategy")).toBe(true);
    expect(isDebugEnabled("cache")).toBe(true);
    expect(isDebugEnabled("other")).toBe(false);
  });

  it("returns true for wildcard", () => {
    setDebugNamespaces("*");
    expect(isDebugEnabled("anything")).toBe(true);
  });
});

describe("formatBytes", () => {
  it("formats bytes correctly at different scales", () => {
    expect(formatBytes(512)).toBe("512B");
    expect(formatBytes(150_000)).toBe("146.5KB");
    expect(formatBytes(2_300_000)).toBe("2.2MB");
    expect(formatBytes(1_500_000_000)).toBe("1.4GB");
  });
});

describe("shortKey", () => {
  it("extracts filename from URL", () => {
    expect(shortKey("https://cdn.example.com/images/hero.jpg")).toBe("hero.jpg");
  });

  it("extracts filename from path", () => {
    expect(shortKey("/var/cache/hero.jpg")).toBe("hero.jpg");
  });

  it("returns key if no path separators", () => {
    expect(shortKey("standalone")).toBe("standalone");
  });
});
