import type { StorageAdapter, DownloadToStorageInit, DownloadToStorageResult, CacheEntry } from "./types.js";
import type { IndexAdapter } from "./index-storage.js";

/**
 * Multi-cache namespacing (design §9.2).
 *
 * `name`-as-prefix is the single, universal isolation mechanism: every key -
 * data, index, range manifests (`:rangemap`), composite member sidecars
 * (`:members`), range/segment blobs (`:range:*` / `:seg:*`), signed-URL
 * sidecars, the idle-decay marker - is transparently prefixed with `${ns}::`
 * before it reaches the underlying adapter. This guarantees two caches sharing
 * one backend (IndexedDB, Cache API, OPFS, Redis, SQLite, memory, …) never
 * collide on data, and that each cache's `getTotalSize()`/`listCacheKeys()` (which
 * the eviction budget reads) only see their own namespace.
 *
 * Wrapping once at construction means every downstream component (RangeStore,
 * composite sidecars, eviction, the index) inherits the prefix automatically -
 * no component does its own ad-hoc name-prefixing.
 */
export const NAMESPACE_SEPARATOR = "::";

/**
 * The namespace a cache takes when `config.name` is not set - and the default
 * name of every web store (Cache API bucket, IndexedDB database, OPFS
 * directory, with `-index` for the index stores), so that a reader looking in
 * DevTools finds the same word the keys are prefixed with.
 *
 * Shared with the native bindings, which use the same word for the directory
 * they create under the OS cache location. The value has no meaning to the
 * engine beyond being a prefix, but a reader debugging storage keys should not
 * have to learn a different vocabulary per platform - and Capacitor's web shim
 * already defaulted to `mediacache` while the core it wraps said `default`,
 * so the same app disagreed with itself across the bridge.
 */
export const DEFAULT_CACHE_NAME = "mediacache";

/**
 * Wrap a {@link StorageAdapter} so every key is transparently namespaced with
 * `${ns}::`. Optional capabilities (`writeAt`, `readAt`, `writeFromPath`,
 * `downloadToStorage`, `move`, `getFilePath`) are forwarded only when the inner adapter
 * implements them, so capability detection (e.g. `sparse` needs `writeAt`)
 * still works through the wrapper.
 */
export function createNamespacedStorageAdapter(inner: StorageAdapter, ns: string): StorageAdapter {
  const prefix = `${ns}${NAMESPACE_SEPARATOR}`;
  const p = (cacheKey: string) => prefix + cacheKey;
  const strip = (cacheKey: string) => (cacheKey.startsWith(prefix) ? cacheKey.slice(prefix.length) : cacheKey);

  const adapter: StorageAdapter = {
    read: (cacheKey) => inner.read(p(cacheKey)),
    write: (cacheKey, data, options) => inner.write(p(cacheKey), data, options),
    delete: (cacheKey) => inner.delete(p(cacheKey)),
    exists: (cacheKey) => inner.exists(p(cacheKey)),
    getSize: (cacheKey) => inner.getSize(p(cacheKey)),

    async listCacheKeys(filter?: string): Promise<string[]> {
      const cacheKeys = await inner.listCacheKeys(prefix + (filter ?? ""));
      // Only surface keys in this namespace, with the prefix stripped so callers
      // see logical keys (round-trips back through `p()` on the next op).
      return cacheKeys.filter((k) => k.startsWith(prefix)).map(strip);
    },

    async getTotalSize(): Promise<number> {
      // Scope the budget to this namespace - a shared backend's other caches
      // must not inflate this one's eviction budget.
      const cacheKeys = await inner.listCacheKeys(prefix);
      let total = 0;
      for (const k of cacheKeys) {
        if (!k.startsWith(prefix)) continue;
        total += (await inner.getSize(k)) ?? 0;
      }
      return total;
    },
  };

  if (inner.writeAt) {
    adapter.writeAt = (cacheKey, offset, data) => inner.writeAt!(p(cacheKey), offset, data);
  }
  if (inner.readAt) {
    adapter.readAt = (cacheKey, offset, length) => inner.readAt!(p(cacheKey), offset, length);
  }
  if (inner.writeFromPath) {
    adapter.writeFromPath = (cacheKey, srcPath, options) => inner.writeFromPath!(p(cacheKey), srcPath, options);
  }
  if (inner.downloadToStorage) {
    adapter.downloadToStorage = (cacheKey: string, url: string, init: DownloadToStorageInit): Promise<DownloadToStorageResult> =>
      inner.downloadToStorage!(p(cacheKey), url, init);
  }
  if (inner.move) {
    adapter.move = (srcKey, destKey) => inner.move!(p(srcKey), p(destKey));
  }
  if (inner.getFilePath) {
    adapter.getFilePath = (cacheKey) => inner.getFilePath!(p(cacheKey));
  }
  if (inner.readContentType) {
    adapter.readContentType = (cacheKey) => inner.readContentType!(p(cacheKey));
  }

  return adapter;
}

/**
 * Wrap an {@link IndexAdapter} with the same `${ns}::` prefix. Tier-0 blob keys
 * and the namespace-sensitive entry fields (`cacheKey`, `parentCacheKey`) are prefixed
 * going in and stripped coming out, so the core always works in logical keys.
 * Optional granular tiers are forwarded only when the inner adapter implements
 * them (capability detection still works through the wrapper).
 */
export function createNamespacedIndexAdapter(inner: IndexAdapter, ns: string): IndexAdapter {
  const prefix = `${ns}${NAMESPACE_SEPARATOR}`;
  const p = (cacheKey: string) => prefix + cacheKey;
  const strip = (cacheKey: string) => (cacheKey.startsWith(prefix) ? cacheKey.slice(prefix.length) : cacheKey);
  const prefixEntry = (e: CacheEntry): CacheEntry => ({
    ...e,
    cacheKey: p(e.cacheKey),
    parentCacheKey: e.parentCacheKey != null ? p(e.parentCacheKey) : e.parentCacheKey,
  });
  const stripEntry = (e: CacheEntry): CacheEntry => ({
    ...e,
    cacheKey: strip(e.cacheKey),
    parentCacheKey: e.parentCacheKey != null ? strip(e.parentCacheKey) : e.parentCacheKey,
  });

  const adapter: IndexAdapter = {
    capabilities: inner.capabilities,
    getBlob: (cacheKey) => inner.getBlob(p(cacheKey)),
    setBlob: (cacheKey, value) => inner.setBlob(p(cacheKey), value),
    deleteBlob: (cacheKey) => inner.deleteBlob(p(cacheKey)),
  };

  if (inner.getEntry) {
    adapter.getEntry = async (cacheKey) => {
      const e = await inner.getEntry!(p(cacheKey));
      return e ? stripEntry(e) : null;
    };
  }
  if (inner.putEntry) {
    adapter.putEntry = (entry) => inner.putEntry!(prefixEntry(entry));
  }
  if (inner.deleteEntry) {
    adapter.deleteEntry = (cacheKey) => inner.deleteEntry!(p(cacheKey));
  }
  if (inner.iterate) {
    adapter.iterate = async function* () {
      for await (const e of inner.iterate!()) {
        if (!e.cacheKey.startsWith(prefix)) continue; // skip other namespaces
        yield stripEntry(e);
      }
    };
  }
  if (inner.putChunk) {
    adapter.putChunk = (parentCacheKey, chunkId, meta) => inner.putChunk!(p(parentCacheKey), chunkId, meta);
  }
  if (inner.deleteChunk) {
    adapter.deleteChunk = (parentCacheKey, chunkId) => inner.deleteChunk!(p(parentCacheKey), chunkId);
  }
  if (inner.getChunks) {
    adapter.getChunks = (parentCacheKey) => inner.getChunks!(p(parentCacheKey));
  }
  if (inner.evictionCandidates) {
    adapter.evictionCandidates = async (policy, descriptor, count, filters) => {
      const cacheKeys = await inner.evictionCandidates!(policy, descriptor, count, filters);
      return cacheKeys.map(strip);
    };
  }

  return adapter;
}

// ── Uniqueness registry ─────────────────────────────────────────────────────
//
// Invariant (design §9.2): resolved names must be unique among live caches that
// share a backend. We scope the registry to (backend identity → set of live
// namespaces) so two caches with separate adapters never false-positive, while
// two caches on the SAME adapter with the same resolved name (the real
// collision, e.g. both defaulting to `mediacache`) throw. Unregistered on
// `dispose()`/`destroy()`.
/** Live resolved namespaces per storage backend. */
const liveNamespaces = new WeakMap<object, Set<string>>();

/**
 * Reserve `ns` on `backend`. Throws if another **live** cache already holds the
 * same namespace on the same backend, because the two would read/write the same
 * `${ns}::` keyspace and mutually clobber the shared index (last-writer-wins on
 * `${ns}::__meta_index__`) - silent metadata loss / orphaned blobs. Each cache
 * sharing a backend must therefore have a distinct `name`.
 *
 * The reservation is released by the returned handle (called from `destroy()`),
 * so disposing a cache frees its name. This is also the HMR/fast-refresh
 * contract: dispose the old instance before the module re-creates it -
 * `import.meta.hot.dispose(...)` (Vite/Rollup) or `module.hot.dispose(...)`
 * (webpack/Next). There is no reliable way to auto-detect a hot reload from
 * inside the library, so the thrown error spells out the fix instead.
 */
export function registerCacheNamespace(backend: object, ns: string): () => void {
  let set = liveNamespaces.get(backend);
  if (!set) {
    set = new Set();
    liveNamespaces.set(backend, set);
  }
  if (set.has(ns)) {
    throw new Error(
      `media-cache: a live cache named "${ns}" already exists on this storage backend.\n` +
        `Caches that share a storage backend must each have a unique \`name\` (\`name\` is\n` +
        `required once more than one cache uses the same storage) - otherwise they share the\n` +
        `"${ns}${NAMESPACE_SEPARATOR}" keyspace and clobber each other's index.\n` +
        `\n` +
        `  • Two separate caches?  Give each a distinct \`name\`.\n` +
        `  • Re-opening the same cache, or seeing this after a hot reload / fast refresh?\n` +
        `    Dispose the previous instance before re-creating it:\n` +
        `      Vite / Rollup:   if (import.meta.hot) import.meta.hot.dispose(() => cache.destroy())\n` +
        `      webpack / Next:  if (module.hot)      module.hot.dispose(() => cache.destroy())`,
    );
  }
  set.add(ns);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    liveNamespaces.get(backend)?.delete(ns);
  };
}
