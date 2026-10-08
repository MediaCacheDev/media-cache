#pragma once

#include <jsi/jsi.h>

namespace mediacache::rn {

/**
 * Installs the new-arch zero-copy host fns that back the byte-range read +
 * composite-member surface (the JSI fast path of `cache.readRange` and
 * `cache.composite(...)`; mirrors `installReadBytesBinding` /
 * `installWriteBytesBinding`). When these are present JS skips the base64
 * bridge entirely and moves bytes as `ArrayBuffer`s with no JSON marshalling.
 *
 * Globals installed:
 *   - `__mc_readRange(instanceId: number, cacheKey: string, start: number,
 *       end: number) -> ArrayBuffer | null` - canonical cross-mode range read
 *       (spans segments in Segmented storage). `null` when the slice isn't
 *       fully present (no implicit network fetch).
 *   - `__mc_compositeReadMember(instanceId: number, parentCacheKey: string,
 *       memberId: string) -> ArrayBuffer | null` - member bytes or `null`.
 *   - `__mc_compositeWriteMember(instanceId: number, parentCacheKey: string,
 *       memberId: string, data: ArrayBuffer, ttlSec: number) -> undefined`.
 *
 * Each looks the cache up via `InstanceRegistry`, so the registered
 * `MediaCache*` MUST outlive the call (the platform layer always
 * `unregisterCache`s before deleting). Idempotent; safe to call from any
 * thread holding the runtime. Reads/writes block the JS thread for the call
 * duration (sub-ms for small members) exactly like the put/read fast paths.
 */
void installCompositeBindings(facebook::jsi::Runtime& runtime);

}  // namespace mediacache::rn
