/**
 * Tests for `NativeMediaCache.prefetch(...)` - the native (device) warm-ahead path.
 *
 * `react-native` is aliased to `__mocks__/react-native.ts` (see
 * `vitest.config.ts`), so `__mockNm.get` is the vitest spy that stands in for
 * the native `get` bridge call. Each recorded call is
 * `[instanceId, url, nativeOpts]`, where `nativeOpts` is the wire object built
 * by `serializeRequestOptions` (priority ints via `PRIORITY_MAP`, tags as a
 * string[], cacheKey passthrough).
 *
 * The `prefetch` overloads themselves loop `_performGet` fire-and-forget, so we
 * assert on the fanned-out `get` calls: the merge semantics (item wins, tags
 * union, shared cacheKey dropped, low-priority default) and the fire-and-forget
 * / idempotency-friendly contract (never rejects per URL, no-op empty batch).
 */
import { describe, it, expect, vi, beforeEach } from "vitest";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
import * as RN from "react-native";
const __mockNm = (RN as unknown as { __mockNm: Record<string, ReturnType<typeof vi.fn>> }).__mockNm;

import { NativeMediaCache, mergePrefetchOptions } from "../native-media-cache";
import type { PrefetchItem } from "../types";

// PRIORITY_MAP.low - prefetch's default download priority.
const PRIORITY_LOW = 2;
const PRIORITY_HIGH = 0;

/** All `nm.get` calls as `{ url, opts }` for easy assertions. */
function getCalls(): Array<{ url: string; opts: Record<string, unknown> }> {
  return __mockNm.get.mock.calls.map((c) => ({
    url: c[1] as string,
    opts: (c[2] ?? {}) as Record<string, unknown>,
  }));
}

describe("NativeMediaCache.prefetch", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    // Restore the default resolved value (a per-test rejection override can
    // otherwise leak into later tests).
    __mockNm.get.mockResolvedValue({
      uri: "/cached/v.mp4",
      fromCache: true,
      sizeBytes: 2048,
      cacheKey: "v.mp4",
    });
    cache = await NativeMediaCache.create({ name: "prefetch" });
  });

  // ── Single-URL form: prefetch(url, options) ──────────────────────
  describe("prefetch(url, options)", () => {
    it("issues one low-priority get and honors this URL's own cacheKey", async () => {
      await cache.prefetch("https://cdn.test/a.mp4", { cacheKey: "custom-a" });

      const calls = getCalls();
      expect(calls).toHaveLength(1);
      expect(calls[0].url).toBe("https://cdn.test/a.mp4");
      expect(calls[0].opts.cacheKey).toBe("custom-a");
      // Defaulted to low because the caller didn't set a priority.
      expect(calls[0].opts.priority).toBe(PRIORITY_LOW);
    });

    it("does NOT warn about cacheKey on the single-URL form (it's that URL's own)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await cache.prefetch("https://cdn.test/a.mp4", { cacheKey: "custom-a" });
      expect(warn).not.toHaveBeenCalled();
      warn.mockRestore();
    });

    it("respects an explicit priority override instead of forcing low", async () => {
      await cache.prefetch("https://cdn.test/a.mp4", { priority: "high" });
      expect(getCalls()[0].opts.priority).toBe(PRIORITY_HIGH);
    });
  });

  // ── URL-array form: prefetch(urls[], sharedOptions) ──────────────
  describe("prefetch(urls[], sharedOptions)", () => {
    it("warms every URL at low priority with the shared tags applied", async () => {
      await cache.prefetch(
        ["https://cdn.test/a.mp4", "https://cdn.test/b.mp4"],
        { tags: ["feed"] },
      );

      const calls = getCalls();
      expect(calls.map((c) => c.url).sort()).toEqual([
        "https://cdn.test/a.mp4",
        "https://cdn.test/b.mp4",
      ]);
      for (const c of calls) {
        expect(c.opts.priority).toBe(PRIORITY_LOW);
        expect(c.opts.tags).toEqual(["feed"]);
      }
    });

    it("is a no-op for an empty array (no native gets)", async () => {
      await cache.prefetch([]);
      expect(__mockNm.get).not.toHaveBeenCalled();
    });
  });

  // ── Per-item form: prefetch(items[], sharedOptions) ──────────────
  describe("prefetch(items[], sharedOptions)", () => {
    it("merges shared+item: item wins per field, tags union, per-item cacheKey honored", async () => {
      const items: PrefetchItem[] = [
        { url: "https://cdn.test/a.mp4" }, // inherits shared wholesale
        {
          url: "https://cdn.test/b.mp4",
          options: { cacheKey: "key-b", tags: ["item-b"], priority: "normal" },
        },
      ];
      await cache.prefetch(items, { tags: ["shared"] });

      const byUrl = Object.fromEntries(getCalls().map((c) => [c.url, c.opts]));

      // Inherited entry: shared tag only, low priority default, no cacheKey.
      expect(byUrl["https://cdn.test/a.mp4"].tags).toEqual(["shared"]);
      expect(byUrl["https://cdn.test/a.mp4"].priority).toBe(PRIORITY_LOW);
      expect(byUrl["https://cdn.test/a.mp4"].cacheKey).toBeUndefined();

      // Overriding entry: union of tags, item priority wins, its own cacheKey.
      expect((byUrl["https://cdn.test/b.mp4"].tags as string[]).sort()).toEqual([
        "item-b",
        "shared",
      ]);
      expect(byUrl["https://cdn.test/b.mp4"].priority).toBe(1); // normal
      expect(byUrl["https://cdn.test/b.mp4"].cacheKey).toBe("key-b");
    });

    it("drops a shared cacheKey and warns (would collide across URLs)", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await cache.prefetch(
        [{ url: "https://cdn.test/a.mp4" }, { url: "https://cdn.test/b.mp4" }],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        { cacheKey: "shared-key" } as any,
      );

      // Structured, so the assertion is on the record rather than on prose:
      // the event names the misuse and the context names the field.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][1]).toBe("api.misuse");
      expect(warn.mock.calls[0][2]).toMatchObject({ field: "cacheKey" });
      for (const c of getCalls()) {
        // No entry got the shared cacheKey (URL derives its own key natively).
        expect(c.opts.cacheKey).toBeUndefined();
      }
      warn.mockRestore();
    });
  });

  // ── Fire-and-forget semantics ────────────────────────────────────
  describe("fire-and-forget", () => {
    it("resolves (does not reject) even when a per-URL get fails", async () => {
      __mockNm.get.mockRejectedValueOnce(new Error("boom"));
      await expect(
        cache.prefetch(["https://cdn.test/a.mp4", "https://cdn.test/b.mp4"]),
      ).resolves.toBeUndefined();
      // Both URLs were still attempted.
      expect(__mockNm.get).toHaveBeenCalledTimes(2);
    });
  });
});

// ── Pure merge-helper unit tests (no native module needed) ─────────
describe("mergePrefetchOptions", () => {
  it("defaults priority to low when neither layer sets one", () => {
    expect(mergePrefetchOptions({}, {}).priority).toBe("low");
  });

  it("lets the item priority win over the low default", () => {
    expect(mergePrefetchOptions({}, { priority: "high" }).priority).toBe("high");
  });

  it("inherits a shared priority when the item leaves it unset", () => {
    expect(mergePrefetchOptions({ priority: "normal" }, {}).priority).toBe("normal");
  });

  it("unions tags from shared and item (deduped)", () => {
    const merged = mergePrefetchOptions({ tags: ["a", "b"] }, { tags: ["b", "c"] });
    expect([...(merged.tags ?? [])].sort()).toEqual(["a", "b", "c"]);
  });

  it("item wins on ttl; inherits shared ttl when item leaves it unset", () => {
    expect(mergePrefetchOptions({ ttl: 100 }, { ttl: 200 }).ttl).toBe(200);
    expect(mergePrefetchOptions({ ttl: 100 }, {}).ttl).toBe(100);
  });
});
