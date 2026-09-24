/**
 * The JS half of the handle-surface parity check.
 *
 * Mirrors `js/react-native/src/__tests__/handle-surface-parity.test.ts`
 * assertion for assertion: the whole point of the RN facade is that
 * `backend.get()` hands back the same handle whether the call landed on the
 * C++ core or on this one, so the two suites are deliberately redundant.
 */
// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createJSBackend } from "../js-media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import type { MediaCacheBackend } from "../backend.js";

const BODY = new TextEncoder().encode("handle-surface-content");

describe("the JS backend returns a real handle", () => {
  let backend: MediaCacheBackend;

  beforeEach(() => {
    backend = createJSBackend({
      storage: new MemoryStorageAdapter(),
      request: vi.fn(async () =>
        new Response(BODY as BodyInit, {
          status: 200,
          headers: {
            "Content-Length": String(BODY.byteLength),
            "Content-Type": "application/octet-stream",
          },
        }),
      ),
    });
  });

  afterEach(() => backend.destroy());

  it("carries the full set of controls", () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    expect(typeof handle.on).toBe("function");
    expect(typeof handle.once).toBe("function");
    expect(typeof handle.onChange).toBe("function");
    expect(typeof handle.cancel).toBe("function");
    expect(typeof handle.setPriority).toBe("function");
    expect(handle.url).toBe("https://cdn.test/hero.jpg");
    expect(typeof handle.key).toBe("string");
    void handle.catch(() => {});
  });

  it("is still a real promise, not just awaitable", async () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    expect(typeof handle.catch).toBe("function");
    expect(typeof handle.finally).toBe("function");
    await expect(handle).resolves.toMatchObject({ key: expect.any(String) });
  });

  it("reports a status drawn from the same five words as native", async () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    // The JS core distinguishes revalidating/revalidated, which the native
    // core does not model; the seam folds its seven states onto the five the
    // facade publishes so a caller sees one vocabulary.
    expect(["idle", "loading", "cached", "failed", "cancelled"]).toContain(handle.status);
    await handle;
    expect(handle.status).toBe("cached");
  });

  it("delivers coarse state through onChange, without opting into progress", async () => {
    const handle = backend.get("https://cdn.test/hero.jpg");
    const states: unknown[] = [];
    handle.onChange((s) => states.push(s));
    await handle;

    // Byte counts are deliberately absent: `downloadProgress` is gated and
    // throttled on both cores, so folding it into state would subscribe every
    // handle to it whether or not anyone was watching.
    for (const s of states) {
      expect(s).not.toHaveProperty("bytesReceived");
      expect(s).not.toHaveProperty("totalBytes");
      expect(s).toHaveProperty("status");
      expect(s).toHaveProperty("key");
    }
    expect(states.at(-1)).toMatchObject({ status: "cached" });
  });

  it("honours onProgress", async () => {
    const onProgress = vi.fn();
    await backend.get("https://cdn.test/hero.jpg", { onProgress });
    expect(onProgress).toHaveBeenCalled();
  });
});
