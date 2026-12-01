/**
 * MediaCache as a range-source byte source, for the players that read through
 * range-source: alpha-video-web and alpha-video-gpu-web, and their React and
 * react-native-web views. Pass the source where a player takes a URL; the
 * player's reads then go through the cache, so each byte is fetched once and
 * kept under the cache's eviction, TTL and offline replay. Byte sources aren't
 * stored by the players themselves.
 *
 * range-source-web isn't a dependency: its two types are copied here, and any
 * object of their shape is a byte source to it.
 */
import type { MediaCache } from "../media-cache.js";
import type { AwaitableStreamHandle, StreamOptions } from "../types.js";

/** range-source-web's `SourceInfo`: what a source knows about its file. */
export interface SourceInfo {
  /** Total length in bytes. */
  size: number;
  /** ETag, or any string that changes when the content does. */
  etag?: string;
  /** Last-Modified, for sources without an ETag. */
  lastModified?: string;
  /** The media type, such as `video/webm`, when the source knows it. */
  contentType?: string;
}

/** range-source-web's `ByteSource`: bytes by offset. */
export interface ByteSource {
  open?(signal?: AbortSignal): Promise<SourceInfo>;
  readonly size?: number;
  read(offset: number, length: number, signal?: AbortSignal): Promise<Uint8Array>;
  close?(): void;
}

/**
 * A byte source reading `url` through `cache`, for alpha-video-web and
 * alpha-video-gpu-web:
 *
 * ```ts
 * import { mediaCacheByteSource } from "media-cache/range-source";
 *
 * player.setSource(mediaCacheByteSource(cache, "https://cdn.example.com/clip.webm"));
 * ```
 *
 * The stream starts at the first `open` or `read`, and `close` ends it.
 *
 * @param options as for `cache.stream()`: cache key, headers, TTL, tags and so on
 */
export function mediaCacheByteSource(cache: MediaCache, url: string, options?: StreamOptions): ByteSource {
  let handle: AwaitableStreamHandle | null = null;
  let closed = false;

  const stream = async (signal?: AbortSignal): Promise<AwaitableStreamHandle> => {
    if (closed) throw new Error("The byte source is closed");
    handle ??= cache.stream(url, options);
    await untilAborted(handle.ready, signal);
    return handle;
  };

  return {
    async open(signal) {
      const h = await stream(signal);
      const size = h.totalSize ?? (await h.getTotalSize());
      // A video still streaming may have no entry yet; range-source then versions by size.
      const entry = cache.getEntrySync(h.cacheKey);
      return {
        size,
        etag: entry?.etag ?? entry?.version ?? undefined,
        contentType: entry?.contentType ?? undefined,
      };
    },

    async read(offset, length, signal) {
      const h = await stream(signal);
      const end = Math.min(offset + length, h.totalSize ?? Infinity);
      if (end <= offset) return new Uint8Array(0);
      // An abort stops the wait, not the fetch: the bytes still go into the cache.
      await untilAborted(h.session.requestRange(offset, end), signal);
      const bytes = await h.session.readRange(offset, end);
      if (!bytes) throw new Error(`MediaCache has no bytes ${offset}-${end - 1} of ${url}`);
      return new Uint8Array(bytes);
    },

    close() {
      closed = true;
      void handle?.destroy();
      handle = null;
    },
  };
}

/** What range-source-web's registry keeps under a name: a byte source per URL. */
export type ByteSourceFactory = (uri: string, init?: { headers?: Record<string, string> }) => ByteSource;

const REGISTRY = Symbol.for("range-source.dataSources");

/** range-source-web's named data sources, on a global symbol so every copy of it shares them. */
function registry(): Map<string, ByteSourceFactory> {
  const scope = globalThis as { [REGISTRY]?: Map<string, ByteSourceFactory> };
  return (scope[REGISTRY] ??= new Map());
}

/** The name {@link registerRangeDataSource} registers under unless given another. */
export const RANGE_DATA_SOURCE_NAME = "mediacache";

/**
 * Registers `cache` with range-source-web under `name`, so a player given that
 * name rather than a source reads through the cache: the react-native-web views
 * of react-native-alpha-video and react-native-alpha-video-gpu
 * (`source={{ uri, dataSource: name }}`). A web app holding the player itself
 * can pass {@link mediaCacheByteSource} instead.
 *
 * @param options as for `cache.stream()`; the player's headers are added to these
 * @returns a function that unregisters it
 */
export function registerRangeDataSource(cache: MediaCache, name = RANGE_DATA_SOURCE_NAME, options?: StreamOptions): () => void {
  const factory: ByteSourceFactory = (uri, init) =>
    mediaCacheByteSource(cache, uri, init?.headers ? { ...options, headers: { ...options?.headers, ...init.headers } } : options);
  registry().set(name, factory);
  return () => {
    if (registry().get(name) === factory) registry().delete(name);
  };
}

function untilAborted<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", onAbort);
        reject(error);
      },
    );
  });
}
