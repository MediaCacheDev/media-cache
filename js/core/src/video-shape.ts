import type { VideoShape, VideoStorageMode } from "./types.js";
import { silentLog, type Log } from "./logging/index.js";

/** The chunk unit used when nothing asks for a different one (4 MiB). */
export const DEFAULT_CHUNK_SIZE_BYTES = 4 * 1024 * 1024;

/** The three video knobs, as they appear on both a cache config and a request. */
export interface VideoShapeOptions {
  videoStorageMode?: VideoShape;
  videoEvictionMode?: VideoShape;
  chunkSizeBytes?: number;
}

/** Outcome of reconciling the cache-level and item-level video shape knobs. */
export interface ResolvedVideoShape {
  storage: VideoShape;
  eviction: VideoShape;
  chunkSizeBytes: number;
  /** True when the storage mode was chosen rather than defaulted. */
  storageExplicit: boolean;
  /**
   * Set when `chunk` eviction was asked for against an *explicit* `whole`
   * storage mode. Chunk eviction can only reclaim space if the bytes are
   * stored in chunks, so eviction falls back to `whole` and the caller warns.
   */
  evictionDowngraded: boolean;
}

/**
 * Apply the item-over-cache override chain to the three video knobs and
 * reconcile the one combination that cannot be honoured.
 *
 * Chunk eviction requires chunked storage. When eviction is `chunk` and the
 * storage mode was merely *defaulted*, storage is promoted to `chunk` - asking
 * for chunk eviction is taken as asking for what makes it work. When storage
 * was *explicitly* `whole`, the caller stated two incompatible things, so the
 * explicit storage choice wins and eviction is downgraded.
 *
 * Mirrors `resolveVideoShape()` in the C++ core so both engines land on the
 * same answer for the same inputs. Pure, so the rules can be tested directly.
 */
export function resolveVideoShape(
  cache: VideoShapeOptions | undefined,
  item: VideoShapeOptions = {}
): ResolvedVideoShape {
  // Both may end up undefined, and that is information we need below: "left
  // alone" and "deliberately whole" are reconciled differently when they
  // collide with chunk eviction.
  const storage = item.videoStorageMode ?? cache?.videoStorageMode;
  const eviction = item.videoEvictionMode ?? cache?.videoEvictionMode;

  let resolvedStorage: VideoShape = storage ?? "whole";
  let resolvedEviction: VideoShape = eviction ?? "whole";
  let evictionDowngraded = false;

  if (resolvedEviction === "chunk" && resolvedStorage === "whole") {
    if (storage !== undefined) {
      resolvedEviction = "whole";
      evictionDowngraded = true;
    } else {
      resolvedStorage = "chunk";
    }
  }

  const requestedSize = item.chunkSizeBytes ?? cache?.chunkSizeBytes ?? 0;
  return {
    storage: resolvedStorage,
    eviction: resolvedEviction,
    chunkSizeBytes: requestedSize > 0 ? requestedSize : DEFAULT_CHUNK_SIZE_BYTES,
    storageExplicit: storage !== undefined,
    evictionDowngraded,
  };
}

/**
 * Warn about the one reconciliation that refuses something the caller asked
 * for. Everything else the resolver does is an adaptation of a value nobody
 * chose, which is not worth a line in anyone's console.
 */
export function warnIfEvictionDowngraded(
  resolved: ResolvedVideoShape,
  log: Log = silentLog
): void {
  if (!resolved.evictionDowngraded) return;
  log.warn("config.option_downgraded", {
    field: "videoEvictionMode",
    reason: "chunk-eviction-needs-chunk-storage",
    message:
      'videoEvictionMode "chunk" reclaims one chunk at a time, which needs the bytes ' +
      'stored in chunks - videoStorageMode is explicitly "whole", so this video will ' +
      "be evicted as a whole instead.",
  });
}

/**
 * Pick the physical layout that delivers a requested shape on this adapter.
 *
 * The public vocabulary has two values; storage has three, because "chunk"
 * means different things to a filesystem and to a key/value store. Which one
 * backs a shape is a capability question the engine answers, not a choice
 * callers should have to make:
 *
 * - `chunk` → `segmented` (a fixed grid of files) where random access exists,
 *   otherwise `chunked` (one blob per written range), which is already chunked
 *   by nature.
 * - `whole` → `sparse` (one growable file) where random access exists. A
 *   key/value adapter cannot store a growable file at all, so it falls back to
 *   `chunked`; the bytes end up split even though nothing asked for that.
 */
export function physicalStorageMode(
  shape: VideoShape,
  canWriteAt: boolean
): VideoStorageMode {
  if (!canWriteAt) return "chunked";
  return shape === "chunk" ? "segmented" : "sparse";
}
