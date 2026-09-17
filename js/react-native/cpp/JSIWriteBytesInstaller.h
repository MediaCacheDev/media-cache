#pragma once

#include <jsi/jsi.h>

namespace mediacache::rn {

/**
 * Installs `globalThis.__mc_writeBytes(instanceId: number,
 * urlOrNull: string | null, data: ArrayBuffer, options: object)
 *   -> string` on the given JSI runtime.
 *
 * Synchronous host fn - mirror of `installReadBytesBinding`. Reads the
 * `ArrayBuffer` zero-copy (no JS-heap allocation, no JSON intermediary)
 * and walks the `options` JSI object field-by-field into a
 * `mediacache::GetOptions`, looks the cache up via `InstanceRegistry`,
 * and calls `cache->put(url, bytes, size, opts)` directly. Returns the resolved
 * cache key on success; throws a `JSError` on validation failure or
 * empty-key result (URL-less puts without `cacheKey`).
 *
 * The host fn assumes the registered C++ `MediaCache*` outlives the
 * call duration - the platform layer must always `unregisterCache`
 * before deleting the cache. It blocks the JS thread for the duration
 * of the put (typically sub-millisecond for small blobs and
 * millisecond-scale for multi-MB writes); for that reason the JS
 * dispatcher is free to fall back to the async bridge `put` for very
 * large payloads in the future. Today it always prefers the JSI path
 * when available - strict latency win across the whole supported
 * payload range vs. the base64-over-bridge path.
 *
 * Idempotent - repeat calls overwrite the existing global. Safe to
 * call from any thread that holds the runtime (the TurboModule call
 * sites already do).
 */
void installWriteBytesBinding(facebook::jsi::Runtime& runtime);

}  // namespace mediacache::rn
