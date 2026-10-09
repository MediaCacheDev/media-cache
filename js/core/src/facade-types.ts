/**
 * The shapes the SDK facades hand to callers, declared once in the core.
 *
 * Companion to `facade-entry.ts`, which does the same job for the entry type
 * and explains why the facade vocabulary differs from the core's own. The
 * split is only by age: entries came first and brought a mapper with them.
 *
 * A facade type belongs here when both engines can produce it and both
 * bindings already declare it - then the shared React Native contract
 * (`react-native/backend.ts`) imports it instead of re-declaring a twin, and
 * the binding's generated copy resolves the same shape from its own
 * `types.ts`. What the compiler checks, a field-name guard script no longer
 * has to.
 *
 * Shapes where the two engines genuinely differ - composite chunk access, the
 * video member store - stay declared in the contract as the narrower thing
 * both can honour. See `docs/react-native-api-design.md` §8.
 */
import { toFacadeEntry, type FacadeCacheEntry } from "./facade-entry.js";
import type {
  CacheStats,
  QueueState,
  RevalidateResult,
  RevalidateUnsupportedReason,
  SyncResult,
} from "./types.js";

/**
 * Cache-wide counters as the facades report them.
 *
 * Wider than the core's own {@link CacheStats}: the facades follow the native
 * cores, which count entries rather than files, publish the download queue
 * alongside the byte totals, and pre-compute `usagePercent` so a caller does
 * not have to know that `maxSizeBytes` can be absent.
 */
export interface FacadeCacheStats {
  totalSizeBytes: number;
  /** 0 rather than null when the cache has no ceiling, matching the bridges. */
  maxSizeBytes: number;
  entryCount: number;
  /** A 0-100 scale, as `EvictionManager::usagePercent()` reports it. */
  usagePercent: number;
  activeDownloads: number;
  queuedDownloads: number;
}

/** A video source for the player bindings. */
export interface FacadeVideoSource {
  uri: string;
  type?: string;
  headers?: Record<string, string>;
}

/**
 * What a reconcile of the index against storage found, as the facades report
 * it.
 *
 * Counts, where the core's own {@link SyncResult} lists the orphaned keys:
 * the native cores return counts across the bridge, and the key lists of a
 * large cache are not something to serialise for a caller who wanted a
 * number.
 */
export interface FacadeSyncResult {
  orphanedEntries: number;
  orphanedFiles: number;
  /** The core's `removedOrphanedFiles`. */
  removedFiles: number;
  /** Entries whose recorded accounting was corrected to match the bytes on disk. */
  repairedEntries: number;
}

/**
 * What a revalidation found, as the facades report it.
 *
 * The core's {@link RevalidateResult} with the facade entry. `entry` is read
 * back after the refetch, so it is `null` if the entry went in between.
 */
export type FacadeRevalidateResult =
  | { status: "updated" | "not-modified"; cacheKey: string; entry: FacadeCacheEntry | null }
  | { status: "failed"; cacheKey: string; error: Error; errorCode?: string }
  | { status: "unsupported"; cacheKey: string; reason: RevalidateUnsupportedReason };

/** Translate the core's revalidation result into the facade shape. */
export function toFacadeRevalidateResult(r: RevalidateResult): FacadeRevalidateResult {
  if (r.status === "updated" || r.status === "not-modified") {
    return { status: r.status, cacheKey: r.cacheKey, entry: toFacadeEntry(r.entry) };
  }
  return r;
}

/** Translate the core's reconcile result into the facade shape. */
export function toFacadeSyncResult(r: SyncResult): FacadeSyncResult {
  return {
    orphanedEntries: r.orphanedEntries.length,
    orphanedFiles: r.orphanedFiles.length,
    removedFiles: r.removedOrphanedFiles,
    repairedEntries: r.repairedEntries,
  };
}

/**
 * Translate the core's counters into the facade shape.
 *
 * Both JS-engine facades derived these five fields by hand before this
 * existed, and only one of them bothered with `usagePercent`.
 *
 * The queue counts come in rather than off the cache because the two callers
 * read them from different places - {@link QueueState} on one side, the
 * metrics snapshot they already awaited on the other - and both are the same
 * two numbers.
 */
export function toFacadeStats(
  s: CacheStats,
  q: Pick<QueueState, "active" | "queued">,
): FacadeCacheStats {
  const maxSizeBytes = s.maxSizeBytes ?? 0;
  return {
    totalSizeBytes: s.totalSizeBytes,
    maxSizeBytes,
    entryCount: s.totalFiles,
    usagePercent: maxSizeBytes > 0 ? (s.totalSizeBytes / maxSizeBytes) * 100 : 0,
    activeDownloads: q.active,
    queuedDownloads: q.queued,
  };
}
