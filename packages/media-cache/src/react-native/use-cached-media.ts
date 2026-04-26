import { useCallback, useMemo } from "react";
import type { CacheStore, ResolveOptions, StoreEntry } from "../state-store.js";
import { useCachedEntry } from "./use-cache-state.js";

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
   * before opening the file, so on-disk I/O is unaffected — but RN's
   * `RCTImageLoader` keys on the full URI string for its in-memory cache, so
   * a stamp change reliably forces a re-decode.
   *
   * `null` until the first resolution completes.
   */
  src: string | null;
  /**
   * Raw version stamp (without the `#v=` prefix). Exposed for consumers that
   * forward `src` to a third-party component which normalises URIs and would
   * strip the fragment — pass `version` as a `key` to force a remount instead:
   *
   * ```tsx
   * const { src, version } = useCachedMedia(url);
   * return <ThirdPartyImage source={{ uri: src }} key={version} />;
   * ```
   *
   * `null` until the first resolution completes.
   */
  version: string | null;
  /** True while the entry is being resolved or downloaded. */
  loading: boolean;
  /** Error message from the last failed resolution, or `null`. */
  error: string | null;
  /**
   * Escape hatch — the full {@link StoreEntry} (etag, size, expiresAt, tags,
   * pinned, etc.) for advanced consumers. Stable by reference within a render.
   */
  entry: StoreEntry;
  /**
   * Imperatively re-issue the resolve. Useful after a "pull-to-refresh"
   * gesture or when the user explicitly asks for a fresh fetch.
   */
  refresh: () => void;
}

/**
 * Derive a stable, change-detecting version stamp from a {@link StoreEntry}.
 *
 * Priority: `etag` (server-provided fingerprint) → `version` (plugin-stamped) →
 * `size:lastAccessedAt` (covers any state mutation including SWR 304 which
 * refreshes `lastAccessedAt` without changing bytes).
 *
 * Returns `null` if the entry hasn't been populated yet (so `src` stays `null`
 * and consumers don't render against a placeholder URI).
 */
function deriveVersion(entry: StoreEntry): string | null {
  if (!entry.uri) return null;
  if (entry.etag) return entry.etag;
  if (entry.version) return entry.version;
  if (entry.size > 0 || entry.lastAccessedAt > 0) {
    return `${entry.size}:${entry.lastAccessedAt}`;
  }
  return null;
}

function stampUri(uri: string, version: string): string {
  // If the URI already carries a fragment (e.g. user pre-stamped it), strip
  // and replace — keeping our stamp authoritative.
  const hashIdx = uri.indexOf("#");
  const base = hashIdx >= 0 ? uri.slice(0, hashIdx) : uri;
  return `${base}#v=${encodeURIComponent(version)}`;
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
 *   1. **Auto-reload on revalidation.** SWR background revalidation now flows
 *      through the store (see `entryRevalidated` handler in
 *      `react-native/backend-store.ts`); this hook stamps the resulting URI
 *      with a `#v=<etag>` fragment so RN's `RCTImageLoader` invalidates its
 *      in-memory cache and re-decodes the new on-disk bytes.
 *   2. **Idiomatic shape.** `{ src, version, loading, error, entry, refresh }`
 *      mirrors the web `useCachedMedia(url) → { uri, loading, … }` API where
 *      possible, with one rename (`uri` → `src`) to make it unambiguous that
 *      this is "what you put in `<Image>`", not a raw cache identifier.
 *
 * For consumers who want the raw `StoreEntry` (no URI stamping, no `version`
 * derivation), keep using {@link useCachedEntry} directly.
 */
export function useCachedMedia(
  store: CacheStore,
  url: string | null | undefined,
  options?: ResolveOptions,
): UseCachedMediaResult {
  const entry = useCachedEntry(store, url, options);

  const version = deriveVersion(entry);
  const src = entry.uri && version ? stampUri(entry.uri, version) : entry.uri;

  const refresh = useCallback(() => {
    if (!url) return;
    store.resolve(url, options);
  }, [store, url, options]);

  const loading =
    entry.resolveStatus === "resolving" ||
    entry.resolveStatus === "downloading" ||
    (!!url && entry.resolveStatus === "idle" && !entry.uri);

  return useMemo(
    () => ({ src, version, loading, error: entry.error, entry, refresh }),
    [src, version, loading, entry, refresh],
  );
}
