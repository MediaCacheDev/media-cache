import type { CachedMedia, CachedMediaWire } from './definitions';

/**
 * Wraps a slim wire-format {@link CachedMediaWire} returned by the native
 * plugin (or web shim) into a public {@link CachedMedia} with `data()`,
 * `text()`, and `json()` body-reader methods. Reads bytes via
 * `fetch(src)`, which uniformly supports `file://` URIs (iOS/Android) and
 * `blob:` / object URLs (web).
 *
 * Bytes do not re-cross the native bridge — they go straight from the
 * file system to JS via the platform's networking layer.
 *
 * Lives in a standalone module (rather than `index.ts`) so reactive
 * watchers in `use-cached-media.ts` can re-use it without creating a
 * circular import (`index.ts` already re-exports `watchMedia`).
 */
export function attachBodyMethods(wire: CachedMediaWire): CachedMedia {
  const readResponse = async (): Promise<Response> => {
    const res = await fetch(wire.src);
    if (!res.ok) {
      throw new Error(
        `[capacitor-media-cache] Failed to read cached body for key "${wire.key}" (src=${wire.src}, status=${res.status})`,
      );
    }
    return res;
  };
  return {
    src: wire.src,
    fromCache: wire.fromCache,
    sizeBytes: wire.sizeBytes,
    key: wire.key,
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
