import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createLogger } from "../logger.js";

describe("createLogger", () => {
  let consoleSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  });

  afterEach(() => {
    consoleSpy.mockRestore();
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
    const msg = consoleSpy.mock.calls[0][0] as string;
    expect(msg).toContain("[MediaCache] HIT");
    expect(msg).toContain("hero.jpg");
    expect(msg).toContain("12ms");
    expect(msg).toContain("2.2MB");
  });

  it("debug=true logs MISS", () => {
    const logger = createLogger(true);
    logger.miss("https://cdn.example.com/product-1.jpg");

    const msg = consoleSpy.mock.calls[0][0] as string;
    expect(msg).toContain("[MediaCache] MISS");
    expect(msg).toContain("product-1.jpg");
    expect(msg).toContain("downloading");
  });

  it("debug=true logs DONE", () => {
    const logger = createLogger(true);
    logger.done("https://cdn.example.com/file.mp4", 340, 156_000);

    const msg = consoleSpy.mock.calls[0][0] as string;
    expect(msg).toContain("[MediaCache] DONE");
    expect(msg).toContain("file.mp4");
    expect(msg).toContain("340ms");
    expect(msg).toContain("152.3KB");
  });

  it("debug=true logs EVICT", () => {
    const logger = createLogger(true);
    logger.evict("https://cdn.example.com/old.jpg", "LRU", 4_200_000);

    const msg = consoleSpy.mock.calls[0][0] as string;
    expect(msg).toContain("[MediaCache] EVICT");
    expect(msg).toContain("old.jpg");
    expect(msg).toContain("LRU");
    expect(msg).toContain("4.0MB");
  });

  it("formats bytes correctly at different scales", () => {
    const logger = createLogger(true);

    logger.hit("small.txt", 1, 512);
    expect(consoleSpy.mock.calls[0][0]).toContain("512B");

    logger.hit("medium.jpg", 1, 150_000);
    expect(consoleSpy.mock.calls[1][0]).toContain("146.5KB");

    logger.hit("large.mp4", 1, 1_500_000_000);
    expect(consoleSpy.mock.calls[2][0]).toContain("1.4GB");
  });
});
