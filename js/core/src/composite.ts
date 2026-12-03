/**
 * Composite entries + members - the reusable "one cache entry, many parts"
 * primitive that underpins HLS/DASH caching and byte-range `get()`.
 *
 * Two layers, both built on the existing {@link RangeStore} (so every
 * StorageAdapter works unchanged - only the physical mode availability differs):
 *
 * - **Layer 1 - composite entry (offset-addressed):** one parent key whose
 *   bytes are written/read by byte offset, with chunk-level eviction
 *   (`writeChunk` / `readChunk` / `ranges` / `evictChunk`). The general
 *   primitive - useful well beyond HLS/DASH (model shards, tiled assets,
 *   sprite atlases, any grouped multi-part resource).
 *
 * - **Layer 2 - members (id-addressed):** a thin allocator + member map
 *   (`id → {offset,len,ttl?}`) on top of Layer 1. A member's first write
 *   appends at the parent's `nextOffset`; presence is **derived from Layer-1
 *   coverage** (no second source of truth) so evicting a chunk simply makes the
 *   member `present:false`. The member map is the *only* new persisted
 *   structure; eviction / SW serving / metrics all reuse the RangeStore.
 *
 * The member-map mutation (read → allocate → persist) is serialised per parent
 * by an in-process async mutex so concurrent/seeked fetches can't collide on
 * the append cursor. Byte writes themselves run outside the lock (distinct
 * offsets never conflict).
 */

import { RangeStore } from "./range-store.js";
import type {
  StorageAdapter,
  VideoStorageMode,
  ByteRange,
  CompositeEntry,
  CompositeMembers,
  CompositeMemberInfo,
  CompositeOptions,
  MemberWriteOptions,
} from "./types.js";
import {
  physicalStorageMode,
  resolveVideoShape,
  type ResolvedVideoShape,
  type VideoShapeOptions,
} from "./video-shape.js";
import { asError } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import { utf8Decode, utf8Encode } from "./utf8.js";

/** Persisted member map lives alongside the RangeStore manifest. */
const MEMBERS_SUFFIX = ":members";

/** One member's slot within the parent's synthetic offset space. */
interface MemberRecord {
  offset: number;
  len: number;
  ttl?: number;
  /** Epoch ms of the last write - the reference point for `ttl`. */
  writtenAt?: number;
}

/**
 * A member past its TTL reads as absent so callers refetch it (live HLS
 * playlists depend on this - `manifestTtl` must actually expire the cached
 * playlist, not just mark it for the next eviction sweep). Its bytes stay on
 * disk until the sweep or an overwrite reclaims them. Records persisted before
 * `writtenAt` existed never expire here (sweep-only), preserving old entries.
 */
function isMemberExpired(rec: MemberRecord): boolean {
  return (
    rec.ttl != null &&
    rec.writtenAt != null &&
    Date.now() - rec.writtenAt > rec.ttl * 1000
  );
}

/**
 * Per-parent member map, persisted at `${parentCacheKey}:members`.
 * `nextOffset` is the atomic append cursor (reload-safe).
 */
interface MemberMap {
  nextOffset: number;
  members: Record<string, MemberRecord>;
}

/** Dependencies the composite manager needs from the owning cache. */
export interface CompositeManagerDeps {
  storage: StorageAdapter;
  /** Where this manager reports degradation. Silent when omitted. */
  log?: Log;
  /** Cache-level video shape defaults, overridden per composite. */
  videoShapeDefaults?: VideoShapeOptions;
  /**
   * Register/refresh the parent (video) entry so it obeys the same TTL / tags /
   * pinned / eviction rules as a `get()` entry. Optional - omitted in isolation
   * unit tests that exercise only the storage primitive.
   */
  onParent?(parentCacheKey: string, options: CompositeOptions): void;
  /**
   * Register a written chunk as a child entry so eviction can drop it
   * individually. `ttlSec` is the per-member TTL when the write came through a
   * member (Layer 2).
   */
  onChunkWritten?(
    parentCacheKey: string,
    fromBytes: number,
    toBytes: number,
    ttlSec?: number,
  ): void;
  /** Drop a child chunk entry when it is explicitly evicted. */
  onChunkEvicted?(parentCacheKey: string, fromBytes: number, toBytes: number): void;
}

/** The composite factory surface exposed on the cache. */
export interface CompositeManager {
  composite(parentCacheKey: string, options?: CompositeOptions): CompositeEntry;
}

/**
 * Is this an adaptive stream (HLS/DASH) rather than a single source read in
 * ranges? Adaptive members are separate objects at manifest-defined sizes, so
 * the storage shape is settled by the format and is not a caller's choice.
 */
export function isAdaptiveComposite(options: CompositeOptions): boolean {
  return (options.composite?.format ?? options.format) != null;
}

/**
 * Resolve the video shape for a composite parent, honouring nested
 * `composite.*` over the flat top-level fields over the cache default.
 *
 * Adaptive parents skip the storage half entirely: they are always chunk
 * stored, which also means chunk eviction is always available to them with
 * none of the promotion or downgrade a progressive video may need.
 */
export function resolveCompositeShape(
  options: CompositeOptions,
  cache?: VideoShapeOptions,
): ResolvedVideoShape {
  const item: VideoShapeOptions = {
    videoStorageMode: isAdaptiveComposite(options)
      ? "chunk"
      : (options.videoStorageMode ?? undefined),
    videoEvictionMode:
      options.composite?.videoEvictionMode ?? options.videoEvictionMode,
    chunkSizeBytes: options.composite?.chunkSizeBytes ?? options.chunkSizeBytes,
  };
  return resolveVideoShape(cache, item);
}

/**
 * Create the per-cache composite manager. Holds the per-parent mutex registry
 * shared across every `composite()` handle for the same parent key, so the
 * offset allocator stays atomic regardless of how many handles are open.
 */
export function createCompositeManager(
  deps: CompositeManagerDeps,
): CompositeManager {
  const log = deps.log ?? silentLog;
  const locks = new Map<string, Promise<unknown>>();

  /** Serialise async work per key (a minimal promise-chain mutex). */
  function withLock<T>(cacheKey: string, fn: () => Promise<T>): Promise<T> {
    const prev = locks.get(cacheKey) ?? Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.then(
      () => {},
      () => {},
    );
    locks.set(cacheKey, tail);
    void tail.then(() => {
      if (locks.get(cacheKey) === tail) locks.delete(cacheKey);
    });
    return run;
  }

  async function loadMemberMap(parentCacheKey: string): Promise<MemberMap> {
    const data = await deps.storage.read(`${parentCacheKey}${MEMBERS_SUFFIX}`);
    if (!data) return { nextOffset: 0, members: {} };
    try {
      const parsed = JSON.parse(utf8Decode(data));
      return {
        nextOffset: parsed.nextOffset ?? 0,
        members: parsed.members ?? {},
      };
    } catch (err) {
      // The parent still has its bytes on disk, but the map naming its members
      // is gone - so members will be re-appended rather than reused.
      log.warn("storage.corrupt", {
        cacheKey: parentCacheKey,
        reason: "member-map-unreadable",
        error: asError(err),
        message: "starting with an empty member map; members of this composite will be re-downloaded",
      });
      return { nextOffset: 0, members: {} };
    }
  }

  async function saveMemberMap(
    parentCacheKey: string,
    map: MemberMap,
  ): Promise<void> {
    const data = utf8Encode(JSON.stringify(map))
      .buffer as ArrayBuffer;
    await deps.storage.write(`${parentCacheKey}${MEMBERS_SUFFIX}`, data);
  }

  function composite(
    parentCacheKey: string,
    options: CompositeOptions = {},
  ): CompositeEntry {
    const shape = resolveCompositeShape(options, deps.videoShapeDefaults);
    // Adaptive members are one blob each on a key/value adapter, which is
    // exactly the per-member reclaim chunk eviction wants, so they never take
    // the fixed-grid segmented shape even where random access is available.
    const mode: VideoStorageMode = isAdaptiveComposite(options)
      ? "chunked"
      : physicalStorageMode(shape.storage, !!deps.storage.writeAt);
    const rangeStore = new RangeStore(
      deps.storage,
      undefined,
      {
        mode,
        modeExplicit: shape.storageExplicit,
        segmentSize: shape.chunkSizeBytes,
      },
      log,
    );

    let parentRegistered = false;
    function ensureParent(): void {
      if (parentRegistered) return;
      parentRegistered = true;
      deps.onParent?.(parentCacheKey, options);
    }

    const members: CompositeMembers = {
      async write(
        memberId: string,
        data: ArrayBuffer,
        opts?: MemberWriteOptions,
      ): Promise<void> {
        ensureParent();
        const len = data.byteLength;
        // Allocate the offset AND persist the bytes inside one critical section:
        // the member-map cursor and the RangeStore manifest are both
        // read-modify-write, so concurrent/seeked member writes to the same
        // parent must serialise to avoid a lost update on either.
        const rec = await withLock(parentCacheKey, async () => {
          const map = await loadMemberMap(parentCacheKey);
          let r = map.members[memberId];
          // First write (or a size change) allocates a fresh appended slot.
          if (!r || r.len !== len) {
            r = { offset: map.nextOffset, len };
            map.nextOffset += len;
            map.members[memberId] = r;
          }
          if (opts?.ttl !== undefined) r.ttl = opts.ttl;
          r.writtenAt = Date.now();
          await saveMemberMap(parentCacheKey, map);
          await rangeStore.writeRange(parentCacheKey, r.offset, data);
          return r;
        });
        deps.onChunkWritten?.(parentCacheKey, rec.offset, rec.offset + len, rec.ttl);
      },

      async read(memberId: string): Promise<ArrayBuffer | null> {
        const map = await loadMemberMap(parentCacheKey);
        const rec = map.members[memberId];
        if (!rec || isMemberExpired(rec)) return null;
        return rangeStore.readRange(parentCacheKey, rec.offset, rec.offset + rec.len);
      },

      async has(memberId: string): Promise<boolean> {
        const map = await loadMemberMap(parentCacheKey);
        const rec = map.members[memberId];
        if (!rec || isMemberExpired(rec)) return false;
        const coverage = await rangeStore.getRangeMap(parentCacheKey);
        return coverage.contains(rec.offset, rec.offset + rec.len);
      },

      async list(): Promise<CompositeMemberInfo[]> {
        const map = await loadMemberMap(parentCacheKey);
        const coverage = await rangeStore.getRangeMap(parentCacheKey);
        return Object.entries(map.members).map(([id, rec]) => ({
          id,
          size: rec.len,
          present: coverage.contains(rec.offset, rec.offset + rec.len),
        }));
      },

      async evict(memberId: string): Promise<void> {
        // Drop the member's bytes but RETAIN its slot record, so it simply
        // becomes `present:false` (mirrors the native C++ `evictMember` and
        // the web "presence is derived from Layer-1 coverage" model). A
        // no-op when the member was never recorded.
        const rec = await withLock(parentCacheKey, async () => {
          const map = await loadMemberMap(parentCacheKey);
          const r = map.members[memberId];
          if (!r) return null;
          await rangeStore.deleteRange(parentCacheKey, r.offset, r.offset + r.len);
          return r;
        });
        if (rec) {
          deps.onChunkEvicted?.(parentCacheKey, rec.offset, rec.offset + rec.len);
        }
      },
    };

    return {
      async writeChunk(offset: number, data: ArrayBuffer): Promise<void> {
        ensureParent();
        // Serialise the manifest read-modify-write per parent (see members.write).
        await withLock(parentCacheKey, () =>
          rangeStore.writeRange(parentCacheKey, offset, data),
        );
        deps.onChunkWritten?.(parentCacheKey, offset, offset + data.byteLength);
      },

      async readChunk(
        offset: number,
        length: number,
      ): Promise<ArrayBuffer | null> {
        return rangeStore.readRange(parentCacheKey, offset, offset + length);
      },

      async ranges(): Promise<ByteRange[]> {
        const coverage = await rangeStore.getRangeMap(parentCacheKey);
        return coverage.toJSON();
      },

      async evictChunk(offset: number, length: number): Promise<void> {
        await withLock(parentCacheKey, () =>
          rangeStore.deleteRange(parentCacheKey, offset, offset + length),
        );
        deps.onChunkEvicted?.(parentCacheKey, offset, offset + length);
      },

      members(): CompositeMembers {
        return members;
      },
    };
  }

  return { composite };
}
