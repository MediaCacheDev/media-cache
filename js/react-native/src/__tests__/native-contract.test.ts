/**
 * What `NativeMediaCache implements MediaCache` added on top of the old class:
 * synchronous entry reads with a fallback for runtimes without the JSI index,
 * the eager install in `create()`, `stream(url, options)`, the widened event
 * payload, and a handle that is a real promise - rejecting where the JS core's
 * does rather than resolving `null`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
// Vitest aliases `react-native` to `__mocks__/react-native.ts`.
import * as RN from "react-native";
import { NativeMediaCache } from "../native-media-cache";
import type { CacheEntry, CacheEvent } from "../types";

const { __mockNm, __emitNativeEvent, __resetNativeEvents } = RN as unknown as {
  __mockNm: Record<string, ReturnType<typeof vi.fn>>;
  __emitNativeEvent: (name: string, payload: unknown) => void;
  __resetNativeEvents: () => void;
};

/** `MediaCache.create` resolves instance id 42 in the mock. */
const INSTANCE = 42;
/** `EVENT_TYPE_MAP` in `native-media-cache.ts`. */
const DOWNLOAD_PROGRESS = 2;
const DOWNLOAD_COMPLETED = 3;
const DOWNLOAD_FAILED = 4;

const ENTRY: CacheEntry = {
  cacheKey: "https://cdn.test/a.jpg",
  url: "https://cdn.test/a.jpg",
  totalSize: 10,
  cachedBytes: 10,
  complete: true,
  createdAt: 1,
  lastAccessedAt: 2,
  expiresAt: 0,
} as CacheEntry;

type Globals = { __mc_index?: unknown; __mc_readBytes?: unknown };

describe("NativeMediaCache - the MediaCache contract", () => {
  let cache: NativeMediaCache;

  beforeEach(async () => {
    for (const fn of Object.values(__mockNm)) {
      if (typeof fn === "function" && "mockClear" in fn) {
        (fn as { mockClear: () => void }).mockClear();
      }
    }
    __resetNativeEvents();
    delete (globalThis as Globals).__mc_index;
    delete (globalThis as Globals).__mc_readBytes;
    const { __resetJSIInstallStateForTests } = await import("../jsi-bridge");
    __resetJSIInstallStateForTests();
    cache = await NativeMediaCache.create({ name: "native-contract" });
  });

  afterEach(() => {
    delete (globalThis as Globals).__mc_index;
  });

  describe("create()", () => {
    it("attempts the JSI install, so the sync fast path is live before any body read", () => {
      expect(__mockNm.installJSI).toHaveBeenCalled();
    });
  });

  describe("getEntrySync", () => {
    it("reads the JSI index when it is installed, without a native call", () => {
      const get = vi.fn(() => ENTRY);
      (globalThis as Globals).__mc_index = { get };

      expect(cache.getEntrySync(ENTRY.cacheKey)).toEqual(ENTRY);
      expect(get).toHaveBeenCalledWith(INSTANCE, ENTRY.cacheKey);
      expect(__mockNm.getEntrySync).not.toHaveBeenCalled();
    });

    it("passes the index's null through as a miss", () => {
      (globalThis as Globals).__mc_index = { get: vi.fn(() => null) };
      expect(cache.getEntrySync("nope")).toBeNull();
      expect(__mockNm.getEntrySync).not.toHaveBeenCalled();
    });

    it("falls back to the blocking native method when there is no index", () => {
      __mockNm.getEntrySync.mockReturnValueOnce(JSON.stringify(ENTRY));

      expect(cache.getEntrySync(ENTRY.cacheKey)).toEqual(ENTRY);
      expect(__mockNm.getEntrySync).toHaveBeenCalledWith(INSTANCE, ENTRY.cacheKey);
    });

    it("decodes the fallback's \"null\" as a miss", () => {
      expect(cache.getEntrySync("nope")).toBeNull();
      expect(__mockNm.getEntrySync).toHaveBeenCalledWith(INSTANCE, "nope");
    });

    it("answers from the fallback when the index read throws, warning only once", () => {
      (globalThis as Globals).__mc_index = {
        get: vi.fn(() => {
          throw new Error("host object torn down");
        }),
      };
      __mockNm.getEntrySync
        .mockReturnValueOnce(JSON.stringify(ENTRY))
        .mockReturnValueOnce(JSON.stringify(ENTRY));
      const warn = vi.spyOn(cache._log, "warn").mockImplementation(() => {});
      const debug = vi.spyOn(cache._log, "debug").mockImplementation(() => {});

      expect(cache.getEntrySync(ENTRY.cacheKey)).toEqual(ENTRY);
      expect(cache.getEntrySync(ENTRY.cacheKey)).toEqual(ENTRY);

      expect(__mockNm.getEntrySync).toHaveBeenCalledTimes(2);
      expect(warn).toHaveBeenCalledTimes(1);
      const failure = warn.mock.calls[0][0];
      expect(debug.mock.calls.filter(([event]) => event === failure)).toHaveLength(1);
    });

    it("throws after destroy rather than reading a dead instance", async () => {
      await cache.destroy();
      expect(() => cache.getEntrySync(ENTRY.cacheKey)).toThrow();
    });
  });

  describe("getMetadataSync", () => {
    it("reads by the key the URL resolves to, as get() would store it", async () => {
      const stripping = await NativeMediaCache.create({ name: "native-contract-qs", includeQueryString: false });
      const get = vi.fn(() => ENTRY);
      (globalThis as Globals).__mc_index = { get };

      expect(stripping.getMetadataSync(`${ENTRY.url}?sig=abc`)).toEqual(ENTRY);
      expect(get).toHaveBeenCalledWith(INSTANCE, ENTRY.cacheKey);
    });

    it("keeps the query string in the key when the cache does (the default)", () => {
      const get = vi.fn(() => null);
      (globalThis as Globals).__mc_index = { get };

      cache.getMetadataSync(`${ENTRY.url}?v=2`);
      expect(get).toHaveBeenCalledWith(INSTANCE, `${ENTRY.url}?v=2`);
    });
  });

  describe("stream(url, options)", () => {
    it("keys the session on options.cacheKey, as prefetchStream does", async () => {
      const handle = await cache.stream("https://cdn.test/v.mp4?sig=1", { cacheKey: "v.mp4" });
      expect(handle.cacheKey).toBe("v.mp4");
      await handle.getTotalSize();
      expect(__mockNm.getTotalSize).toHaveBeenCalledWith(INSTANCE, "v.mp4");
    });

    it("defaults the key to the url", async () => {
      const handle = await cache.stream("https://cdn.test/v.mp4");
      expect(handle.cacheKey).toBe("https://cdn.test/v.mp4");
    });

    it("stopDownloads idles the session's player without destroying the session", async () => {
      const handle = await cache.stream("https://cdn.test/v.mp4");
      handle.stopDownloads();
      expect(__mockNm.sessionPlayerIdle).toHaveBeenCalledWith(INSTANCE, handle.sessionId);
      expect(__mockNm.destroyStreamingSession).not.toHaveBeenCalled();
    });
  });

  describe("event payload", () => {
    it("on(): a failure carries its message as error as well as reason", () => {
      const seen: CacheEvent[] = [];
      cache.on("downloadFailed", (e) => seen.push(e));
      __emitNativeEvent("MediaCacheEvent", {
        instanceId: INSTANCE,
        type: DOWNLOAD_FAILED,
        cacheKey: ENTRY.cacheKey,
        reason: "HTTP 503",
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]).toMatchObject({ type: "downloadFailed", reason: "HTTP 503", error: "HTTP 503" });
    });

    it("on(): any event's reason is its error too, as on the JS engine", () => {
      const seen: CacheEvent[] = [];
      cache.on("downloadCompleted", (e) => seen.push(e));
      __emitNativeEvent("MediaCacheEvent", {
        instanceId: INSTANCE,
        type: DOWNLOAD_COMPLETED,
        cacheKey: ENTRY.cacheKey,
        sizeBytes: 10,
        reason: "revalidated",
      });
      expect(seen[0]).toMatchObject({ reason: "revalidated", error: "revalidated", sizeBytes: 10 });
    });

    it("on(): an event without a reason has no error", () => {
      const seen: CacheEvent[] = [];
      cache.on("downloadCompleted", (e) => seen.push(e));
      __emitNativeEvent("MediaCacheEvent", { instanceId: INSTANCE, type: DOWNLOAD_COMPLETED, cacheKey: ENTRY.cacheKey });
      expect(seen[0].error).toBeUndefined();
    });

    it("on(): progress with no advertised total omits totalBytes rather than reporting 0", () => {
      const seen: CacheEvent[] = [];
      cache.on("downloadProgress", (e) => seen.push(e));
      __emitNativeEvent("MediaCacheEvent", {
        instanceId: INSTANCE,
        type: DOWNLOAD_PROGRESS,
        cacheKey: ENTRY.cacheKey,
        bytesReceived: 512,
        totalBytes: 0,
      });
      expect(seen[0].totalBytes).toBeUndefined();
    });

    it("on(): progress fills sizeBytes from bytesReceived", () => {
      const seen: CacheEvent[] = [];
      cache.on("downloadProgress", (e) => seen.push(e));
      __emitNativeEvent("MediaCacheEvent", {
        instanceId: INSTANCE,
        type: DOWNLOAD_PROGRESS,
        cacheKey: ENTRY.cacheKey,
        bytesReceived: 512,
        totalBytes: 1024,
      });
      expect(seen[0]).toMatchObject({ bytesReceived: 512, totalBytes: 1024, sizeBytes: 512 });
    });

    it("once(): carries the same fields as on(), reason and error included", async () => {
      const pending = cache.once("downloadFailed");
      // `once` registers natively before it listens for the resolve; let it.
      await Promise.resolve();
      __emitNativeEvent("MediaCacheEvent", {
        instanceId: INSTANCE,
        type: DOWNLOAD_FAILED,
        cacheKey: ENTRY.cacheKey,
        reason: "timeout",
      });
      await expect(pending).resolves.toMatchObject({
        type: "downloadFailed",
        cacheKey: ENTRY.cacheKey,
        reason: "timeout",
        error: "timeout",
      });
    });
  });

  describe("get() handle", () => {
    it("is a real promise: catch and finally work on it directly", async () => {
      const handle = cache.get(ENTRY.url);
      const onFinally = vi.fn();
      const media = await handle.catch(() => null).finally(onFinally);
      expect(media).toMatchObject({ cacheKey: "v.mp4" });
      expect(onFinally).toHaveBeenCalledTimes(1);
      expect(Object.prototype.toString.call(handle)).toBe("[object Promise]");
    });

    it("rejects on a soft miss instead of resolving null", async () => {
      __mockNm.get.mockResolvedValueOnce(null);
      const handle = cache.get(ENTRY.url);
      await expect(handle).rejects.toThrow(/did not resolve to an entry/);
    });

    it("rejects a cancel with an AbortError, and status says why", async () => {
      const handle = cache.get(ENTRY.url);
      handle.cancel();
      await expect(handle).rejects.toMatchObject({ name: "AbortError" });
      expect(handle.status).toBe("cancelled");
      expect(handle.state.error?.name).toBe("AbortError");
    });

    it("reports options.onProgress for its own key, and stops once settled", async () => {
      const onProgress = vi.fn();
      const handle = cache.get(ENTRY.url, { onProgress });
      const progress = (bytesReceived: number) =>
        __emitNativeEvent("MediaCacheEvent", {
          instanceId: INSTANCE,
          type: DOWNLOAD_PROGRESS,
          cacheKey: handle.cacheKey,
          bytesReceived,
          totalBytes: 1024,
          percent: bytesReceived / 10.24,
        });

      progress(256);
      __emitNativeEvent("MediaCacheEvent", {
        instanceId: INSTANCE,
        type: DOWNLOAD_PROGRESS,
        cacheKey: "someone-else",
        bytesReceived: 1,
        totalBytes: 2,
      });
      await handle;
      progress(512);

      expect(onProgress).toHaveBeenCalledTimes(1);
      expect(onProgress).toHaveBeenCalledWith({ bytesReceived: 256, totalBytes: 1024, percent: 25 });
    });

    it("exposes the resolved key on its state before settling", () => {
      const handle = cache.get(`${ENTRY.url}?sig=1`, { cacheKey: "hero" });
      expect(handle.state.cacheKey).toBe("hero");
      handle.cancel();
      handle.catch(() => {});
    });
  });

  describe("composite().list()", () => {
    it("reports each member's size, which the contract names size", async () => {
      const members = await cache.composite("bundle").list();
      expect(members[0]).toMatchObject({ id: "seg-0", length: 2, size: 2 });
    });
  });
});
