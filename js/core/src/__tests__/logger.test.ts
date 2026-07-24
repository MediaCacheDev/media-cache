import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createLogger } from "../logger.js";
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

describe("createLogger (legacy API)", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "debug").mockImplementation(() => {});
    vi.spyOn(console, "warn").mockImplementation(() => {});
    resetDebugNamespaces();
    resetLogger();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    resetDebugNamespaces();
    resetLogger();
  });

  it("debug=false produces no output", () => {
    const logger = createLogger(false);
    logger.hit("test-key", 5, 1024);
    logger.miss("test-key");
    logger.done("test-key", 100, 2048);
    logger.evict("test-key", "lru", 4096);
    logger.store("test-key", 1024);
    logger.revalidate("test-key");
    logger.retry("test-url", 0, 3, 1000, "network error");

    expect(consoleSpy).not.toHaveBeenCalled();
  });

  it("debug=true logs HIT with formatted output", () => {
    const logger = createLogger(true);
    logger.hit("https://cdn.example.com/hero.jpg", 12, 2_300_000);

    expect(consoleSpy).toHaveBeenCalledTimes(1);
    const msg = consoleSpy.mock.calls[0].join(" ");
    expect(msg).toContain("[cache:cache]");
    expect(msg).toContain("HIT");
    expect(msg).toContain("hero.jpg");
    expect(msg).toContain("12ms");
    expect(msg).toContain("2.2MB");
  });

  it("debug=true logs MISS", () => {
    const logger = createLogger(true);
    logger.miss("https://cdn.example.com/product-1.jpg");

    const msg = consoleSpy.mock.calls[0].join(" ");
    expect(msg).toContain("[cache:cache]");
    expect(msg).toContain("MISS");
    expect(msg).toContain("product-1.jpg");
    expect(msg).toContain("downloading");
  });

  it("debug=true logs DONE", () => {
    const logger = createLogger(true);
    logger.done("https://cdn.example.com/file.mp4", 340, 156_000);

    const msg = consoleSpy.mock.calls[0].join(" ");
    expect(msg).toContain("[cache:cache]");
    expect(msg).toContain("DONE");
    expect(msg).toContain("file.mp4");
    expect(msg).toContain("340ms");
    expect(msg).toContain("152.3KB");
  });

  it("debug=true logs EVICT", () => {
    const logger = createLogger(true);
    logger.evict("https://cdn.example.com/old.jpg", "LRU", 4_200_000);

    const msg = consoleSpy.mock.calls[0].join(" ");
    expect(msg).toContain("[cache:cache]");
    expect(msg).toContain("EVICT");
    expect(msg).toContain("old.jpg");
    expect(msg).toContain("LRU");
    expect(msg).toContain("4.0MB");
  });
});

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
