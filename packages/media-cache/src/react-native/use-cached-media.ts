import { useCallback, useMemo } from "react";
import type { CacheStore, ResolveOptions, StoreEntry } from "../state-store.js";
import type { CachedMedia, HandleStatus } from "../types.js";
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
  /**
   * Lifecycle status — mirrors the cross-platform `HandleStatus` enum
   * used by the web `useCachedMedia` hooks, the Capacitor watcher, and the
   * Flutter `MediaCache.watch()` Stream.
   *
   * On React Native this maps from the underlying `entry.resolveStatus`:
   *
   * - `"idle"` — no URL bound (or URL bound but no resolution attempted yet).
   * - `"downloading"` — `resolveStatus === "resolving"` or `"downloading"`.
   * - `"cached"` — bytes are available on disk (`entry.src` is set).
   * - `"error"` — most recent resolution failed.
   *
   * `"revalidating"` and `"revalidated"` are part of the shared enum for
   * cross-platform parity but the RN state-store does not currently emit
   * a hook-level "fresh bytes just landed" signal. To detect SWR
   * revalidation on RN, watch the `version` field (or use it as the React
   * `key` on the consumer component) — it flips on every meaningful entry
   * mutation, including 304 TTL refreshes and 200 byte swaps.
   */
  status: HandleStatus;
  /**
   * Most recent failed resolution, or `null`. Aligned with the
   * cross-platform web hooks (React/Vue/Solid/Svelte/Preact/Angular)
   * which surface `Error | null` rather than a stringified message —
   * preserves the original `Error.name` / cause chain for richer client
   * error handling.
   */
  error: Error | null;
  /**
   * Resolved cache entry — same shape as the JS-core {@link CachedMedia}
   * (with `data()` / `text()` / `json()` body-reader methods). `null`
   * while loading, after an unrecoverable error, or when no URL is
   * bound.
   *
   * Cross-platform parity with the React / Solid / Preact / Vue /
   * Svelte / Angular / Capacitor / Flutter hooks. Read
   * `entry.metadata.size` / `.etag` / `.expiresAt` / `.tags` for the
   * advanced fields previously exposed at the top-level `entry:
   * StoreEntry` shape — the underlying {@link StoreEntry} extends
   * {@link CacheEntry}, so all of those fields flow through unchanged
   * onto `entry.metadata`.
   *
   * For consumers that need the live `resolveStatus` / `progress`
   * fields off the keyed store row, drop down to {@link useCachedEntry}
   * directly — those are RN-specific and don't have web counterparts,
   * so they stay off this cross-platform shape.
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
 * Priority: `etag` (server-provided fingerprint) → `version` (plugin-stamped) →
 * `size:lastAccessedAt` (covers any state mutation including SWR 304 which
 * refreshes `lastAccessedAt` without changing bytes).
 *
 * Returns `null` if the entry hasn't been populated yet (so `src` stays `null`
 * and consumers don't render against a placeholder URI).
 */
function deriveVersion(entry: StoreEntry): string | null {
  if (!entry.src) return null;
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
 * Build a JS-core {@link CachedMedia} from a {@link StoreEntry} so the RN
 * hook can return the same `entry` shape as every other framework
 * binding. Body methods read from the on-disk `entry.src` via
 * `fetch(src)`, which on React Native supports both `file://` paths
 * (iOS / Android) and `content://` (Android) URIs natively without
 * additional bridging — bytes flow through the platform networking layer
 * straight to JS, never re-crossing the TurboModule boundary.
 *
 * `StoreEntry extends CacheEntry`, so the metadata is just the same
 * object widened — no field copying or shape reconciliation needed.
 */
function toCachedMedia(storeEntry: StoreEntry, src: string): CachedMedia {
  const readResponse = async (): Promise<Response> => {
    const res = await fetch(src);
    if (!res.ok) {
      throw new Error(
        `[media-cache/react-native] Failed to read cached body for key "${storeEntry.key}" (src=${src}, status=${res.status})`,
      );
    }
    return res;
  };
  return {
    src,
    // RN file-backed entry never goes through "downloaded" / "passthrough"
    // — once `entry.src` is set, we have on-disk bytes and the canonical
    // status is "cached". Revalidation flips the version stamp without
    // mutating this enum value (mirrors the Capacitor watcher).
    status: "cached",
    metadata: storeEntry,
    fromCache: true,
    async data(): Promise<ArrayBuffer> {
      return (await readResponse()).arrayBuffer();
    },
    async text(): Promise<string> {
      return (await readResponse()).text();
    },
    async json<T = unknown>(): Promise<T> {
      return (await readResponse()).json() as Promise<T>;
    },
  };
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
 *      mirrors the web `useCachedMedia(url) → { src, loading, … }` API.
 *      The `src` field name (renamed from `uri` in April 2026) makes it
 *      unambiguous that this is "what you put in `<Image>`", not a raw
 *      cache identifier — and matches the field name used by Capacitor and
 *      Flutter for cross-platform parity.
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
  const src = entry.src && version ? stampUri(entry.src, version) : entry.src;

  const refresh = useCallback(() => {
    if (!url) return;
    store.resolve(url, options);
  }, [store, url, options]);

  const loading =
    entry.resolveStatus === "resolving" ||
    entry.resolveStatus === "downloading" ||
    (!!url && entry.resolveStatus === "idle" && !entry.src);

  const status = deriveStatus(url, entry);
  const error = useMemo<Error | null>(
    () => (entry.error ? new Error(entry.error) : null),
    [entry.error],
  );
  // Only build a CachedMedia once on-disk bytes are available — before
  // that `entry.src` is null and there's nothing for body methods to
  // read. We pass the *stamped* `src` (with `#v=...` fragment) rather
  // than the raw `entry.src` so `state.entry.src === state.src`,
  // matching the JS-core / Capacitor / Flutter contract. The fragment
  // is stripped by `fetch()` before opening the file, so body methods
  // still read the correct bytes from disk.
  const cachedMedia = useMemo<CachedMedia | null>(
    () => (src && entry.src ? toCachedMedia(entry, src) : null),
    [entry, src],
  );

  return useMemo(
    () => ({ src, version, loading, status, error, entry: cachedMedia, refresh }),
    [src, version, loading, status, error, cachedMedia, refresh],
  );
}

/**
 * Map the keyed-store `resolveStatus` (`"idle" | "resolving" | "cached" |
 * "downloading" | "error"`) onto the cross-platform {@link HandleStatus}
 * vocabulary used by the web hooks, Capacitor, and Flutter.
 *
 * `"resolving"` collapses into `"downloading"` since both represent "we're
 * working on producing bytes for the consumer". `"revalidating"` and
 * `"revalidated"` are not currently surfaced on RN — see {@link
 * UseCachedMediaResult.status} for the rationale.
 */
function deriveStatus(
  url: string | null | undefined,
  entry: StoreEntry,
): HandleStatus {
  if (entry.error || entry.resolveStatus === "error") return "error";
  if (entry.resolveStatus === "resolving" || entry.resolveStatus === "downloading") {
    return "downloading";
  }
  if (entry.src) return "cached";
  if (url && entry.resolveStatus === "idle") return "downloading";
  return "idle";
}
