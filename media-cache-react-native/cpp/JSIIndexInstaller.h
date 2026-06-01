#pragma once

#include <jsi/jsi.h>

namespace mediacache::rn {

/**
 * Installs `globalThis.__mc_index` — a plain JS object carrying six JSI
 * host-function properties that give the JS side synchronous, zero-copy
 * reads of the C++ `MediaCache` metadata index (the canonical in-memory
 * `CacheIndex`) plus its aggregated stats / metrics counters. (Built from
 * host functions rather than a
 * `jsi::HostObject` because the latter did not surface on `globalThis`
 * under Hermes bridgeless new arch.) This is the Tier 3
 * optimisation from `rn-jsi-index-sharing-plan.md`: it lets
 * `createBackendCacheStore` read cached-entry metadata directly from the
 * native index instead of mirroring it into a JS `Record` over the
 * bridge (`list()` rehydration + per-event `getEntry()` patches).
 *
 * ## Shape
 *
 * The host object exposes four function properties. Each takes the
 * JS-visible `instanceId` (assigned by the platform module on `create()`)
 * as its first argument, resolved to the underlying `mediacache::MediaCache*`
 * via the process-wide `InstanceRegistry` — the same registry the
 * `__mc_writeBytes` fast path uses, already populated on `create()` and
 * cleared on `destroyInstance()` for both iOS and Android:
 *
 *   - `__mc_index.size(instanceId): number`
 *   - `__mc_index.keys(instanceId): string[]`
 *   - `__mc_index.get(instanceId, key): Entry | null`
 *   - `__mc_index.entries(instanceId): Array<[key, Entry]>`
 *   - `__mc_index.stats(instanceId): Stats | null`
 *   - `__mc_index.metrics(instanceId): Metrics | null`
 *
 * Each `Entry` is serialised to the same 9-field shape the bridge
 * `getEntry` returns (`BackendCacheEntry`): `{ key, url, totalSize,
 * cachedBytes, complete, createdAt, lastAccessedAt, expiresAt, pinned }`.
 * `Stats` mirrors the 5-field `BackendCacheStats` and `Metrics` the
 * 16-field `BackendCacheMetrics` returned by the bridge `stats()` /
 * `metrics()` — letting the store refresh those snapshot slices on every
 * event without a bridge round-trip.
 *
 * Binding through the registry (rather than a per-instance global) keeps
 * the native side instance-agnostic, reuses the existing lifecycle
 * wiring, and means an unknown / torn-down `instanceId` simply yields
 * `null` / `[]` / `0` rather than a dangling read.
 *
 * Idempotent — repeat calls overwrite the existing global. Safe to call
 * from any thread that holds the runtime (the TurboModule call sites
 * already do). Reads run on the JS thread; `MediaCache::getMetadata` /
 * `listAll` take the index's own lock, so concurrent reads from the JS
 * thread don't block the C++ writer thread beyond the brief copy.
 *
 * Throws nothing; on a missing instance the host fns return empty
 * results so the JS adapter can fall back to the bridge mirror.
 */
void installIndexBinding(facebook::jsi::Runtime& runtime);

} // namespace mediacache::rn
