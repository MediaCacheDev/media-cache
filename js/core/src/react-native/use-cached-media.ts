import { useCallback, useMemo } from "react";
import type { ResolveOptions, StoreEntry, DownloadState, InMemoryBody } from "../state-store.js";
import type { CachedMedia, HandleStatus } from "../types.js";
import type { CacheBindingOptions } from "../cache-registry.js";
import { useCachedEntry, useCacheDownload } from "./use-cache-state.js";
import { useCacheStoreContext } from "./context.js";
import { objectUrlFor } from "../src-resolution.js";

export interface UseCachedMediaOptions
  extends ResolveOptions,
    CacheBindingOptions {}

/**
 * High-level result returned by {@link useCachedMedia}.
 *
 * Designed for the common case: drop `src` straight onto a `<Image source={{ uri }}>`
 * and the component re-renders with fresh pixels every time the underlying entry
 * changes (cache miss → store, SWR background revalidation → store, eviction, etc.).
 */
export interface UseCachedMediaResult {
  /**
   * URI to pass to `<Image source={{ uri }}>` (or any other RN media component).
   *
   * Carries a `#v=<stamp>` fragment derived from the entry's `etag`, plugin
   * `version`, or `(size, lastAccessedAt)` fallback. The fragment is stripped
   * by both Android (`File()`/Glide/Fresco) and iOS (`URL(fileURLWithPath:)`)
   * before opening the file, so on-disk I/O is unaffected - but RN's
   * `RCTImageLoader` keys on the full URI string for its in-memory cache, so
   * a stamp change reliably forces a re-decode.
   *
   * `null` until the first resolution completes.
   */
  src: string | null;
  /**
   * Raw version stamp (without the `#v=` prefix). Exposed for consumers that
   * forward `src` to a third-party component which normalises URIs and would
   * strip the fragment - pass `version` as a `cacheKey` to force a remount instead.
   */
  version: string | null;
  /** True while the entry is being resolved or downloaded. */
  loading: boolean;
  /**
   * Lifecycle status - mirrors the cross-platform {@link HandleStatus} enum.
   *
   *  - `"idle"` - no URL bound, or URL bound but no resolution started yet.
   *  - `"downloading"` - a request is in flight (any of: pending, started,
   *    progress events landing).
   *  - `"cached"` - bytes are on disk and `src` is non-null.
   *  - `"error"` - the most recent resolve attempt failed; consult `error`.
   */
  status: HandleStatus;
  /**
   * Most recent failed resolution, or `null`. Cleared on the next successful
   * resolve.
   */
  error: Error | null;
  /**
   * Resolved cache entry - same shape as the JS-core {@link CachedMedia}
   * (with `data()` / `text()` / `json()` body-reader methods). `null` while
   * loading, after an unrecoverable error, or when no URL is bound.
   */
  entry: CachedMedia | null;
  /**
   * Imperatively re-issue the resolve. Useful after a "pull-to-refresh"
   * gesture or when the user explicitly asks for a fresh fetch.
   */
  refresh: () => void;
}

/**
 * Derive a stable, change-detecting version stamp from a {@link StoreEntry}.
 *
 * Priority: `etag` → `version` → `size:lastAccessedAt`. Returns `null` until
 * the entry has been resolved - `src === null` means no resolve has happened
 * yet, while `""` means one has and the bytes simply live somewhere with no
 * URL (memory storage off the web), which is still worth a version stamp.
 */
function deriveVersion(entry: StoreEntry | null): string | null {
  if (!entry?.complete || entry.src === null) return null;
  if (entry.etag) return entry.etag;
  if (entry.version) return entry.version;
  if (entry.size > 0 || entry.lastAccessedAt > 0) {
    return `${entry.size}:${entry.lastAccessedAt}`;
  }
  return null;
}

function stampUri(uri: string, version: string): string {
  const hashIdx = uri.indexOf("#");
  const base = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
  return `${base}#v=${encodeURIComponent(version)}`;
}

/**
 * Build a JS-core {@link CachedMedia} from a {@link StoreEntry} so the RN
 * hook can return the same `entry` shape as every other framework binding.
 *
 * The common path on RN is `<Image source={{ uri: src }} />` - the platform
 * Image component reads bytes off disk itself, so the `data()` / `text()` /
 * `json()` methods on the returned entry are an escape hatch (kept around
 * for cross-platform shape parity) rather than the primary flow.
 *
 * A network-only row has no file behind `src`, so its `body` (held by the
 * store) is read instead.
 */
function toCachedMedia(storeEntry: StoreEntry, src: string, body: InMemoryBody | null): CachedMedia {
  const readResponse = async (): Promise<Response> => {
    const res = await fetch(src);
    if (!res.ok) {
      throw new Error(
        `[media-cache/react-native] Failed to read cached body for key "${storeEntry.cacheKey}" (src=${src}, status=${res.status})`,
      );
    }
    return res;
  };
  const media: CachedMedia = {
    src,
    status: "cached",
    metadata: storeEntry,
    fromCache: body === null,
    async data(): Promise<ArrayBuffer> {
      return body ? body.data() : (await readResponse()).arrayBuffer();
    },
    async text(): Promise<string> {
      return body ? body.text() : (await readResponse()).text();
    },
    async json<T = unknown>(): Promise<T> {
      return body ? body.json<T>() : ((await readResponse()).json() as Promise<T>);
    },
    objectUrl: () =>
      objectUrlFor(
        media,
        () => media.data(),
        storeEntry.contentType ?? "application/octet-stream",
      ),
  };
  return media;
}

/**
 * Map `(entry, download)` onto the cross-platform {@link HandleStatus}
 * vocabulary used by the web hooks, Capacitor, and Flutter.
 */
function deriveStatus(
  url: string | null | undefined,
  entry: StoreEntry | null,
  download: DownloadState | null,
): HandleStatus {
  if (entry?.error) return "error";
  if (download?.status === "failed") return "error";
  if (download?.status === "downloading" || download?.status === "pending") {
    return "downloading";
  }
  if (entry?.complete && entry.src !== null) return "cached";
  if (url) return "downloading"; // about to start (effect not run yet)
  return "idle";
}

/**
 * High-level reactive hook for cached media on React Native.
 *
 * ```tsx
 * const { src, loading } = useCachedMedia(store, "https://cdn/photo.jpg");
 * return src ? <Image source={{ uri: src }} /> : <ActivityIndicator />;
 * ```
 *
 * Wraps {@link useCachedEntry} and adds:
 *
 *   1. **Auto-reload on revalidation.** SWR background revalidation flows
 *      through the store; this hook stamps the resulting URI with a
 *      `#v=<etag>` fragment so RN's `RCTImageLoader` invalidates its
 *      in-memory cache and re-decodes the new on-disk bytes.
 *   2. **Idiomatic shape.** `{ src, version, loading, error, entry, refresh }`
 *      mirrors the web `useCachedMedia(url)` API.
 *   3. **Live progress / status** derived from `downloads[cacheKey]` instead of
 *      sitting on the keyed entry - the entry only carries the durable
 *      `src` + `error` fields.
 *
 * For consumers who want the raw {@link StoreEntry} (no URI stamping, no
 * `version` derivation), use {@link useCachedEntry} directly.
 */
export function useCachedMedia(
  url: string | null | undefined,
  options?: UseCachedMediaOptions,
): UseCachedMediaResult {
  const store = useCacheStoreContext(options);
  const entry = useCachedEntry(url, options);
  const cacheKey = options?.cacheKey ?? url ?? "";
  const download = useCacheDownload(cacheKey, options);

  const version = deriveVersion(entry);
  const src = entry?.src && version ? stampUri(entry.src, version) : entry?.src ?? null;

  const refresh = useCallback(() => {
    if (!url) return;
    store.resolve(url, options);
  }, [store, url, options]);

  const status = deriveStatus(url, entry, download);
  const loading = status === "downloading";
  const error = useMemo<Error | null>(
    () => (entry?.error ? new Error(entry.error) : null),
    [entry?.error],
  );

  // Only build a CachedMedia once on-disk bytes are available - before that
  // `entry?.src` is null and there's nothing for body methods to read. We
  // pass the *stamped* `src` so `entry.src === state.src`, matching the
  // JS-core / Capacitor / Flutter contract. The fragment is stripped by
  // `fetch()` before opening the file, so body methods still read the
  // correct bytes from disk. A network-only row may have an empty `src` and
  // still have a body.
  const body = entry ? store.inMemoryBody?.(entry.cacheKey) ?? null : null;
  const cachedMedia = useMemo<CachedMedia | null>(
    () => (entry && (src || body) ? toCachedMedia(entry, src ?? "", body) : null),
    [entry, src, body],
  );

  return useMemo(
    () => ({ src, version, loading, status, error, entry: cachedMedia, refresh }),
    [src, version, loading, status, error, cachedMedia, refresh],
  );
}

/**
 * Convenience hook - same flow as {@link useCachedMedia} but returns
 * just the resolved URL (or `null` while resolving). Saves a destructure
 * for the common `<Image source={{ uri: cachedSrc }} />` case where only
 * the URL is needed.
 *
 * Cross-framework parity with `useCachedSrc` (React, Preact, Vue),
 * `createCachedSrc` (Solid), and `cachedSrc` (Svelte action).
 */
export function useCachedSrc(
  url: string | null | undefined,
  options?: UseCachedMediaOptions,
): string | null {
  return useCachedMedia(url, options).src;
}
