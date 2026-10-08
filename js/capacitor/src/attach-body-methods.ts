import type { CachedMedia, CachedMediaWire } from './definitions';
import { toWebViewSrc } from './webview-src';

/**
 * Wraps a slim wire-format {@link CachedMediaWire} returned by the native
 * plugin (or web shim) into a public {@link CachedMedia} with `data()`,
 * `text()`, and `json()` body-reader methods. Reads bytes via `fetch(src)` -
 * over Capacitor's local bridge server on iOS/Android and the object URL on
 * web. See {@link toWebViewSrc}, which is what makes the native path
 * fetchable in the first place.
 *
 * Bytes do not re-cross the native bridge - they go straight from the
 * file system to JS via the platform's networking layer.
 *
 * Lives in a standalone module (rather than `index.ts`) so reactive
 * watchers in `use-cached-media.ts` can re-use it without creating a
 * circular import (`index.ts` already re-exports `watchMedia`).
 */
export function attachBodyMethods(wire: CachedMediaWire): CachedMedia {
  // Converted once and used for both the value the caller binds and the value
  // the body readers fetch, so `entry.src` and `entry.text()` cannot disagree
  // about which file they mean.
  const src = toWebViewSrc(wire.src);
  const readResponse = async (): Promise<Response> => {
    const res = await fetch(src);
    if (!res.ok) {
      throw new Error(
        `[media-cache-capacitor] Failed to read cached body for key "${wire.cacheKey}" (src=${src}, status=${res.status})`,
      );
    }
    return res;
  };
  return {
    src,
    fromCache: wire.fromCache,
    sizeBytes: wire.sizeBytes,
    cacheKey: wire.cacheKey,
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
 * A result whose body the plugin sent over the bridge because no file holds it:
 * network-only, or stored by an adapter that keeps no files. `src` is a `blob:`
 * URL over the same bytes the readers return; the caller owns it and frees it
 * with `URL.revokeObjectURL`.
 */
export function attachInMemoryBody(wire: CachedMediaWire, bytes: ArrayBuffer): CachedMedia {
  const text = (): string => new TextDecoder('utf-8').decode(bytes);
  return {
    src: URL.createObjectURL(new Blob([bytes])),
    fromCache: wire.fromCache,
    sizeBytes: wire.sizeBytes,
    cacheKey: wire.cacheKey,
    async data(): Promise<ArrayBuffer> {
      return bytes;
    },
    async text(): Promise<string> {
      return text();
    },
    async json<T = unknown>(): Promise<T> {
      return JSON.parse(text()) as T;
    },
  };
}
