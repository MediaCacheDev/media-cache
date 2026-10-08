import type { BackendCacheEntry, BackendCacheStats, BackendCacheMetrics, BackendLog } from "./backend.js";
import { asError } from "../errors.js";
import { silentLog } from "../logging/index.js";

/**
 * JSI zero-copy index fast path (Tier 3 of `rn-jsi-index-sharing-plan.md`).
 *
 * When the native module installs `globalThis.__mc_index` (a JSI
 * HostObject backed by the C++ `MediaCache` metadata index - see
 * `js/react-native/cpp/JSIIndexInstaller.cpp`),
 * `createBackendCacheStore` can read cached-entry metadata **synchronously**
 * straight from the canonical native index, instead of mirroring it into a
 * JS `Record` over the bridge (`list()` rehydration + per-event
 * `getEntry()` patches).
 *
 * The host object is process-wide and instance-agnostic: every method
 * takes the JS-visible `instanceId` as its first argument and resolves the
 * live `MediaCache*` through the C++ `InstanceRegistry`. This module wraps
 * it in a per-instance `BoundIndex` so callers get the ergonomic
 * `idx.get(cacheKey)` / `idx.size` / `idx.keys()` / `idx.entries()` surface the
 * plan describes - with the `instanceId` baked in.
 *
 * Returns `null` whenever the fast path is unavailable (Hermes off,
 * old paper arch without JSI, web, or a mocked native module in tests),
 * so the store transparently falls back to the bridge mirror.
 */
export interface IndexHostObject {
  size(instanceId: number): number;
  keys(instanceId: number): string[];
  get(instanceId: number, cacheKey: string): BackendCacheEntry | null;
  entries(instanceId: number): Array<[string, BackendCacheEntry]>;
  /** Aggregated cache stats (`BackendCacheStats`). May be absent on older natives. */
  stats?(instanceId: number): BackendCacheStats | null;
  /** Aggregated cache metrics (16-field `BackendCacheMetrics`). May be absent on older natives. */
  metrics?(instanceId: number): BackendCacheMetrics | null;
}

/** A `instanceId`-bound view over the JSI index host object. */
export interface BoundIndex {
  /** Number of top-level entries in the native index. */
  readonly size: number;
  /** Keys of all top-level entries. */
  keys(): string[];
  /** A single entry by key, or `null` if absent. Synchronous, zero-copy. */
  get(cacheKey: string): BackendCacheEntry | null;
  /** All top-level `[cacheKey, entry]` pairs. */
  entries(): Array<[string, BackendCacheEntry]>;
  /**
   * Aggregated cache stats read synchronously from native, or `null` if the
   * host object predates this binding (graceful fallback to the bridge).
   */
  stats(): BackendCacheStats | null;
  /**
   * Aggregated cache metrics read synchronously from native, or `null` if the
   * host object predates this binding (graceful fallback to the bridge).
   */
  metrics(): BackendCacheMetrics | null;
}

declare global {
  // eslint-disable-next-line no-var
  var __mc_index: IndexHostObject | undefined;
}

/** True iff the JSI index host object is installed and ready to call. */
export function isJSIIndexInstalled(): boolean {
  return typeof (globalThis as { __mc_index?: IndexHostObject }).__mc_index === "object" &&
    (globalThis as { __mc_index?: IndexHostObject }).__mc_index !== null;
}

/**
 * Returns a `instanceId`-bound view over the JSI index host object, or
 * `null` if the fast path isn't installed (or no `instanceId` is known -
 * a JS backend, for instance, has no native index to share).
 *
 * The returned view is a thin synchronous wrapper: every read forwards to
 * the host object, which forwards to the same C++ index the SDK holds. No
 * JS-side copy is retained.
 */
export function getBoundIndex(
  instanceId: number | undefined,
  log: BackendLog = silentLog,
): BoundIndex | null {
  if (instanceId === undefined || instanceId === null) return null;
  const idx = (globalThis as { __mc_index?: IndexHostObject }).__mc_index;
  if (!idx || typeof idx.get !== "function") return null;

  // Every read here degrades to an empty answer, which the UI shows as an empty
  // cache - indistinguishable from a cache that genuinely holds nothing. These
  // are synchronous per-render reads and a torn-down host object fails on all of
  // them, so only the first failure per method is worth a warning.
  const reported = new Set<string>();
  function read<T>(method: string, fallback: T, fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      const first = !reported.has(method);
      reported.add(method);
      const record = { method: `index.${method}`, reason: "jsi-read", error: asError(err) };
      if (first) log.warn("bridge.call_failed", record);
      else log.debug("bridge.call_failed", record);
      return fallback;
    }
  }

  return {
    get size(): number {
      return read("size", 0, () => idx.size(instanceId));
    },
    keys(): string[] {
      return read("keys", [], () => idx.keys(instanceId));
    },
    get(cacheKey: string): BackendCacheEntry | null {
      return read("get", null, () => idx.get(instanceId, cacheKey));
    },
    entries(): Array<[string, BackendCacheEntry]> {
      return read("entries", [], () => idx.entries(instanceId));
    },
    stats(): BackendCacheStats | null {
      return read("stats", null, () =>
        typeof idx.stats === "function" ? idx.stats(instanceId) : null,
      );
    },
    metrics(): BackendCacheMetrics | null {
      return read("metrics", null, () =>
        typeof idx.metrics === "function" ? idx.metrics(instanceId) : null,
      );
    },
  };
}
