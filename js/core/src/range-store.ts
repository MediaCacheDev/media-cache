import type {
  StorageAdapter,
  ByteRange,
  VideoStorageMode,
} from "./types.js";
import { RangeMap } from "./range-map.js";
import type { TeeBuffer } from "./tee-buffer.js";
import { asError } from "./errors.js";
import { silentLog, type Log } from "./logging/index.js";
import { utf8Decode, utf8Encode } from "./utf8.js";

const RANGE_PREFIX = ":range:";
const SEG_PREFIX = ":seg:";
const RANGEMAP_SUFFIX = ":rangemap";

/** Default fixed segment size for `videoStorageMode: "segmented"` (4 MiB). */
export const DEFAULT_SEGMENT_SIZE = 4 * 1024 * 1024;

/**
 * Unified range manifest persisted at `${cacheKey}:rangemap`.
 *
 * One source of truth for a partially-cached resource - replaces the old
 * split between a ranges-only `:rangemap` array and the `.meta` sidecar:
 *
 * - `ranges`      - merged byte coverage (what {@link RangeMap} holds).
 * - `mode`        - physical on-disk shape (`chunked` | `segmented` | `sparse`).
 *   The manifest is **self-describing**: a reader (including the off-thread
 *   Service Worker) dispatches on this, never on how it was configured.
 * - `fragments`   - `chunked` mode: the individually-stored fragment blobs
 *   (`${cacheKey}:range:${fromBytes}-${toBytes}`). Lets reads locate the backing blobs
 *   directly from the manifest instead of a per-read `listCacheKeys()` scan.
 * - `segments`    - `segmented` mode: the segment indices that hold data
 *   (blobs live at `${cacheKey}:seg:${n}`). `segmentSize` records the unit.
 * - `totalSize` / `contentType` - folded in from the old `.meta` sidecar so
 *   an off-thread reader serves `206 Partial Content` from one manifest read.
 * - `signedUrl` / `signedUrlExpiresAt` - the last-resolved real fetch URL for a
 *   key whose `src` is decoupled from the origin (signed/URL-less streams). The
 *   page resolves it once (warm/probe) and persists it here so a controlling
 *   Service Worker can reuse it for serve-and-fill without its own resolver,
 *   re-resolving only on expiry/403. Absent for plain (URL-keyed) streams.
 * - `resolverScope` - how that URL was resolved (`item` = a per-call
 *   `resolveSignedUrl`; `cache` = the cache-level resolver). Lets the SW route a
 *   refresh to the matching resolver tier.
 */
export interface RangeManifest {
  ranges: ByteRange[];
  mode?: VideoStorageMode;
  fragments: ByteRange[];
  segments?: number[];
  segmentSize?: number;
  totalSize?: number;
  contentType?: string;
  signedUrl?: string;
  signedUrlExpiresAt?: number;
  resolverScope?: "item" | "cache";
}

/** Persistable manifest meta - folded into the manifest by {@link RangeStore.setMeta}. */
export interface RangeManifestMeta {
  totalSize?: number;
  contentType?: string;
  signedUrl?: string;
  signedUrlExpiresAt?: number;
  resolverScope?: "item" | "cache";
}

/** Construction options for {@link RangeStore}. */
export interface RangeStoreConfig {
  /**
   * Physical on-disk shape for writes. Default `"chunked"`. Reads dispatch on
   * the manifest's recorded mode, so a store can read any shape regardless of
   * this setting.
   */
  mode?: VideoStorageMode;
  /**
   * Whether `mode` came from a caller's explicit `videoStorageMode` rather
   * than a default. Only affects whether a capability downgrade is worth
   * warning about: refusing something that was asked for deserves a line in
   * the console, quietly adapting something nobody chose does not.
   */
  modeExplicit?: boolean;
  /** Fixed segment size for `"segmented"` mode, in bytes. Default 4 MiB (`DEFAULT_SEGMENT_SIZE`). */
  segmentSize?: number;
}

/**
 * Range-aware storage layer built on top of any StorageAdapter.
 *
 * Maps logical byte-range reads/writes onto one of three physical shapes
 * (see {@link VideoStorageMode}) while exposing a single coverage view via
 * the {@link RangeMap}. The manifest at `${cacheKey}:rangemap` records the shape so
 * any reader (main thread or Service Worker) can serve the bytes back.
 *
 * When an optional {@link TeeBuffer} is provided, recently-written data is
 * also held in RAM so that reads immediately following writes avoid a
 * storage round-trip (e.g. IndexedDB or disk).
 */
export class RangeStore {
  private tee?: TeeBuffer;
  private mode: VideoStorageMode;
  private segmentSize: number;
  /** The tail of the in-flight manifest read-modify-write chain, per key. */
  private manifestLocks = new Map<string, Promise<unknown>>();

  constructor(
    private storage: StorageAdapter,
    tee?: TeeBuffer,
    config: RangeStoreConfig = {},
    private readonly log: Log = silentLog
  ) {
    this.tee = tee;
    this.segmentSize = config.segmentSize ?? DEFAULT_SEGMENT_SIZE;

    let mode = config.mode ?? "chunked";
    // `sparse` writes one growable file via random-access `writeAt()`. Adapters
    // without it (IndexedDB, Cache API, Memory) can't do sparse, so degrade to
    // `chunked` rather than failing at the first write. The manifest then
    // records `chunked`, keeping reads (and the off-thread SW) consistent.
    if (mode === "sparse" && !storage.writeAt) {
      if (config.modeExplicit) {
        this.log.warn("config.option_downgraded", {
          field: "videoStorageMode",
          reason: "adapter-has-no-writeAt",
          message:
            'videoStorageMode "whole" stores the video as one growable file, which needs a ' +
            "random-access adapter (writeAt(), e.g. OPFS); this one has none, so the bytes " +
            "are stored in chunks instead.",
        });
      }
      mode = "chunked";
    }
    this.mode = mode;
  }

  /**
   * The mode this store lays down a **new** resource in, after capability
   * resolution - it may differ from the requested one (e.g. `sparse` →
   * `chunked` on a non-random-access adapter).
   *
   * It does not decide how an *existing* resource is written. Both reads and
   * writes dispatch on the mode recorded in that resource's own manifest,
   * because a resource can outlive the store that created it: the Service
   * Worker builds its own `RangeStore` with no mode at all, and filling one gap
   * of a sparse video as chunks would leave the bytes the page already wrote
   * where no reader will look for them.
   */
  get effectiveMode(): VideoStorageMode {
    return this.mode;
  }

  /**
   * Run a read-modify-write of one key's manifest with no other one
   * interleaved.
   *
   * Every write updates that key's coverage map, and concurrent writes to one
   * video are the normal case rather than the exception: the MSE feeder fills
   * its playback window while an explicit `requestRange` fills the rest, and
   * off the main thread the Service Worker fills gaps of its own. Unserialised,
   * two of them load the same manifest, each adds its own range, and the later
   * save wins - dropping a range whose bytes are sitting on disk. Nothing
   * detects that: the next session reads the coverage map, believes the range
   * was never fetched, and downloads it again.
   *
   * Locks are per key, so unrelated videos still write in parallel.
   */
  private async withManifestLock<T>(cacheKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.manifestLocks.get(cacheKey);
    // Swallow the predecessor's rejection: it belongs to that caller, and a
    // failed write must not stop the ones queued behind it.
    const mine = (previous ? previous.catch(() => {}) : Promise.resolve()).then(fn);
    this.manifestLocks.set(cacheKey, mine);
    try {
      return await mine;
    } finally {
      // Whoever is last out clears the entry, so the map tracks live writes
      // rather than every key this store has ever touched.
      if (this.manifestLocks.get(cacheKey) === mine) this.manifestLocks.delete(cacheKey);
    }
  }

  /**
   * Write a byte range for a resource.
   * If a TeeBuffer is attached, the data is also kept in RAM for fast reads.
   */
  async writeRange(
    cacheKey: string,
    fromBytes: number,
    data: ArrayBuffer
  ): Promise<void> {
    await this.withManifestLock(cacheKey, async () => {
      // Loaded here rather than in each strategy so the dispatch below and the
      // bookkeeping afterwards agree on one manifest.
      const manifest = await this.loadManifest(cacheKey);
      switch (manifest.mode ?? this.mode) {
        case "sparse":
          await this.writeSparse(cacheKey, fromBytes, data, manifest);
          break;
        case "segmented":
          await this.writeSegmented(cacheKey, fromBytes, data, manifest);
          break;
        default:
          await this.writeChunked(cacheKey, fromBytes, data, manifest);
          break;
      }
    });
    this.tee?.write(cacheKey, fromBytes, data);
  }

  /**
   * Read bytes [fromBytes, toBytes) for a resource.
   * Checks the in-memory TeeBuffer first to avoid a storage round-trip.
   * Returns null if the requested range is not fully cached.
   */
  async readRange(
    cacheKey: string,
    fromBytes: number,
    toBytes: number
  ): Promise<ArrayBuffer | null> {
    // Fast path: TeeBuffer hit (no async I/O)
    const teeHit = this.tee?.read(cacheKey, fromBytes, toBytes);
    if (teeHit) return teeHit;

    const manifest = await this.loadManifest(cacheKey);
    const map = RangeMap.fromJSON(manifest.ranges);
    if (!map.contains(fromBytes, toBytes)) return null;

    switch (manifest.mode ?? "chunked") {
      case "sparse":
        return this.readSparse(cacheKey, fromBytes, toBytes);
      case "segmented":
        return this.readSegmented(cacheKey, manifest, fromBytes, toBytes);
      default:
        return this.readChunked(cacheKey, manifest, fromBytes, toBytes);
    }
  }

  /**
   * Get the RangeMap tracking which bytes are cached.
   */
  async getRangeMap(cacheKey: string): Promise<RangeMap> {
    const manifest = await this.loadManifest(cacheKey);
    return RangeMap.fromJSON(manifest.ranges);
  }

  /**
   * Get the full range manifest (ranges + physical index + meta).
   */
  async getManifest(cacheKey: string): Promise<RangeManifest> {
    return this.loadManifest(cacheKey);
  }

  /**
   * Record stream metadata (`totalSize` / `contentType`) into the manifest.
   * Folds in what used to live in the `.meta` sidecar so an off-thread reader
   * (the SW) can serve `206 Partial Content` from a single manifest read.
   */
  async setMeta(
    cacheKey: string,
    meta: RangeManifestMeta
  ): Promise<void> {
    await this.withManifestLock(cacheKey, async () => {
      const manifest = await this.loadManifest(cacheKey);
      if (meta.totalSize != null) manifest.totalSize = meta.totalSize;
      if (meta.contentType != null) manifest.contentType = meta.contentType;
      if (meta.signedUrl != null) manifest.signedUrl = meta.signedUrl;
      if (meta.signedUrlExpiresAt != null) {
        manifest.signedUrlExpiresAt = meta.signedUrlExpiresAt;
      }
      if (meta.resolverScope != null) manifest.resolverScope = meta.resolverScope;
      await this.saveManifest(cacheKey, manifest);
    });
  }

  /**
   * Read the stream metadata (`totalSize` / `contentType` / signed-URL state)
   * from the manifest.
   */
  async getMeta(cacheKey: string): Promise<RangeManifestMeta> {
    const manifest = await this.loadManifest(cacheKey);
    return {
      totalSize: manifest.totalSize,
      contentType: manifest.contentType,
      signedUrl: manifest.signedUrl,
      signedUrlExpiresAt: manifest.signedUrlExpiresAt,
      resolverScope: manifest.resolverScope,
    };
  }

  /**
   * Get which sub-ranges of [fromBytes, toBytes) are missing (need fetching).
   */
  async getMissing(
    cacheKey: string,
    fromBytes: number,
    toBytes: number
  ): Promise<ByteRange[]> {
    const map = await this.getRangeMap(cacheKey);
    return map.getMissing(fromBytes, toBytes);
  }

  /**
   * Check if the full file is cached (given known total size).
   */
  async isComplete(cacheKey: string, totalSize: number): Promise<boolean> {
    const map = await this.getRangeMap(cacheKey);
    return map.contains(0, totalSize);
  }

  /**
   * Assemble all cached ranges into a single contiguous ArrayBuffer.
   * Returns null if there are gaps (the file is incomplete).
   */
  async assembleFile(
    cacheKey: string,
    totalSize: number
  ): Promise<ArrayBuffer | null> {
    return this.readRange(cacheKey, 0, totalSize);
  }

  /**
   * Get total cached bytes for a resource.
   */
  async getCachedBytes(cacheKey: string): Promise<number> {
    const map = await this.getRangeMap(cacheKey);
    return map.getTotalBytes();
  }

  /**
   * Delete a single range [fromBytes, toBytes) for a resource and update the manifest.
   * Used by eviction to remove individual video chunks/segments.
   *
   * - `chunked`   - deletes the exact `key:range:fromBytes-toBytes` blob.
   * - `segmented` - deletes every segment file wholly inside [fromBytes, toBytes).
   * - `sparse`    - no physical sub-range delete (single file); coverage is
   *   dropped from the manifest only. Sparse eviction is whole-file via
   *   {@link deleteAll}.
   */
  async deleteRange(cacheKey: string, fromBytes: number, toBytes: number): Promise<void> {
    await this.withManifestLock(cacheKey, async () => {
      const manifest = await this.loadManifest(cacheKey);
      const mode = manifest.mode ?? "chunked";

      if (mode === "chunked") {
        await this.storage.delete(`${cacheKey}${RANGE_PREFIX}${fromBytes}-${toBytes}`);
        manifest.fragments = manifest.fragments.filter(
          (f) => !(f.fromBytes === fromBytes && f.toBytes === toBytes)
        );
      } else if (mode === "segmented") {
        const segSize = manifest.segmentSize ?? this.segmentSize;
        const remaining = new Set(manifest.segments ?? []);
        for (const n of manifest.segments ?? []) {
          const segStart = n * segSize;
          const segEnd = segStart + segSize;
          if (segStart >= fromBytes && segEnd <= toBytes) {
            await this.storage.delete(`${cacheKey}${SEG_PREFIX}${n}`);
            remaining.delete(n);
          }
        }
        manifest.segments = Array.from(remaining).sort((a, b) => a - b);
      }
      // sparse: nothing to delete physically here.

      const map = RangeMap.fromJSON(manifest.ranges);
      map.remove(fromBytes, toBytes);
      manifest.ranges = map.toJSON();
      await this.saveManifest(cacheKey, manifest);
    });
  }

  /**
   * Delete all range data for a resource.
   */
  async deleteAll(cacheKey: string): Promise<void> {
    const manifest = await this.loadManifest(cacheKey);
    const mode = manifest.mode ?? "chunked";

    if (mode === "chunked") {
      for (const f of manifest.fragments) {
        await this.storage.delete(`${cacheKey}${RANGE_PREFIX}${f.fromBytes}-${f.toBytes}`);
      }
    } else if (mode === "segmented") {
      for (const n of manifest.segments ?? []) {
        await this.storage.delete(`${cacheKey}${SEG_PREFIX}${n}`);
      }
    } else {
      await this.storage.delete(this.sparseKey(cacheKey));
    }
    await this.storage.delete(`${cacheKey}${RANGEMAP_SUFFIX}`);
  }

  /**
   * Set the read cursor (playhead position) for a key, activating hot-zone
   * filtering in the TeeBuffer. Only data near this position will be kept
   * in memory; background downloads far from the cursor are ignored.
   */
  setReadCursor(cacheKey: string, offset: number): void {
    this.tee?.setReadCursor(cacheKey, offset);
  }

  /**
   * Reset (discard) the in-memory tee data for a key, e.g. after a seek.
   */
  resetTee(cacheKey: string): void {
    this.tee?.reset(cacheKey);
  }

  /**
   * Access the underlying TeeBuffer (if any), e.g. to resize after
   * discovering video bitrate.
   */
  getTeeBuffer(): TeeBuffer | undefined {
    return this.tee;
  }

  // ─── Physical strategies: chunked ─────────────────────────

  private async writeChunked(
    cacheKey: string,
    fromBytes: number,
    data: ArrayBuffer,
    manifest: RangeManifest
  ): Promise<void> {
    const toBytes = fromBytes + data.byteLength;
    await this.storage.write(`${cacheKey}${RANGE_PREFIX}${fromBytes}-${toBytes}`, data);

    manifest.mode = "chunked";
    const map = RangeMap.fromJSON(manifest.ranges);
    map.add(fromBytes, toBytes);
    manifest.ranges = map.toJSON();
    if (!manifest.fragments.some((f) => f.fromBytes === fromBytes && f.toBytes === toBytes)) {
      manifest.fragments.push({ fromBytes, toBytes });
    }
    await this.saveManifest(cacheKey, manifest);
  }

  private async readChunked(
    cacheKey: string,
    manifest: RangeManifest,
    fromBytes: number,
    toBytes: number
  ): Promise<ArrayBuffer | null> {
    const fragments = manifest.fragments
      .filter((f) => f.fromBytes < toBytes && f.toBytes > fromBytes)
      .sort((a, b) => a.fromBytes - b.fromBytes);
    if (fragments.length === 0) return null;

    const result = new Uint8Array(toBytes - fromBytes);
    for (const f of fragments) {
      const data = await this.storage.read(
        `${cacheKey}${RANGE_PREFIX}${f.fromBytes}-${f.toBytes}`
      );
      if (!data) return null;
      const srcView = new Uint8Array(data);
      const copyStart = Math.max(fromBytes, f.fromBytes) - f.fromBytes;
      const copyEnd = Math.min(toBytes, f.toBytes) - f.fromBytes;
      const destOffset = Math.max(fromBytes, f.fromBytes) - fromBytes;
      result.set(srcView.subarray(copyStart, copyEnd), destOffset);
    }
    return result.buffer as ArrayBuffer;
  }

  // ─── Physical strategies: segmented ───────────────────────

  private async writeSegmented(
    cacheKey: string,
    fromBytes: number,
    data: ArrayBuffer,
    manifest: RangeManifest
  ): Promise<void> {
    const toBytes = fromBytes + data.byteLength;
    const segSize = this.segmentSize;
    const incoming = new Uint8Array(data);
    const touched: number[] = [];

    let n = Math.floor(fromBytes / segSize);
    for (let segStart = n * segSize; segStart < toBytes; segStart += segSize, n++) {
      const segEnd = segStart + segSize;
      const wStart = Math.max(fromBytes, segStart);
      const wEnd = Math.min(toBytes, segEnd);
      const inSegOffset = wStart - segStart;
      const slice = toArrayBuffer(incoming.subarray(wStart - fromBytes, wEnd - fromBytes));
      const segKey = `${cacheKey}${SEG_PREFIX}${n}`;

      if (this.storage.writeAt) {
        await this.storage.writeAt(segKey, inSegOffset, slice);
      } else {
        // Read-modify-write fallback for plain key/value adapters.
        const existing = await this.storage.read(segKey);
        const existingLen = existing ? existing.byteLength : 0;
        const out = new Uint8Array(
          Math.max(existingLen, inSegOffset + slice.byteLength)
        );
        if (existing) out.set(new Uint8Array(existing), 0);
        out.set(new Uint8Array(slice), inSegOffset);
        await this.storage.write(segKey, out.buffer as ArrayBuffer);
      }
      touched.push(n);
    }

    manifest.mode = "segmented";
    manifest.segmentSize = segSize;
    const map = RangeMap.fromJSON(manifest.ranges);
    map.add(fromBytes, toBytes);
    manifest.ranges = map.toJSON();
    manifest.segments = Array.from(
      new Set([...(manifest.segments ?? []), ...touched])
    ).sort((a, b) => a - b);
    await this.saveManifest(cacheKey, manifest);
  }

  private async readSegmented(
    cacheKey: string,
    manifest: RangeManifest,
    fromBytes: number,
    toBytes: number
  ): Promise<ArrayBuffer | null> {
    const segSize = manifest.segmentSize ?? this.segmentSize;
    const result = new Uint8Array(toBytes - fromBytes);

    let n = Math.floor(fromBytes / segSize);
    for (let segStart = n * segSize; segStart < toBytes; segStart += segSize, n++) {
      const segEnd = segStart + segSize;
      const rStart = Math.max(fromBytes, segStart);
      const rEnd = Math.min(toBytes, segEnd);
      const inSegOffset = rStart - segStart;
      const len = rEnd - rStart;
      const segKey = `${cacheKey}${SEG_PREFIX}${n}`;

      let slice: ArrayBuffer | null;
      if (this.storage.readAt) {
        slice = await this.storage.readAt(segKey, inSegOffset, len);
      } else {
        const blob = await this.storage.read(segKey);
        if (!blob) return null;
        slice = new Uint8Array(blob).slice(inSegOffset, inSegOffset + len)
          .buffer as ArrayBuffer;
      }
      if (!slice || slice.byteLength < len) return null;
      result.set(new Uint8Array(slice), rStart - fromBytes);
    }
    return result.buffer as ArrayBuffer;
  }

  // ─── Physical strategies: sparse ──────────────────────────

  private async writeSparse(
    cacheKey: string,
    fromBytes: number,
    data: ArrayBuffer,
    manifest: RangeManifest
  ): Promise<void> {
    if (!this.storage.writeAt) {
      throw new Error(
        'videoStorageMode "sparse" requires a storage adapter that implements ' +
          "writeAt() (e.g. OPFS). Use \"chunked\" or \"segmented\" instead."
      );
    }
    const toBytes = fromBytes + data.byteLength;
    await this.storage.writeAt(this.sparseKey(cacheKey), fromBytes, data);

    manifest.mode = "sparse";
    const map = RangeMap.fromJSON(manifest.ranges);
    map.add(fromBytes, toBytes);
    manifest.ranges = map.toJSON();
    await this.saveManifest(cacheKey, manifest);
  }

  private async readSparse(
    cacheKey: string,
    fromBytes: number,
    toBytes: number
  ): Promise<ArrayBuffer | null> {
    if (!this.storage.readAt) return null;
    const data = await this.storage.readAt(this.sparseKey(cacheKey), fromBytes, toBytes - fromBytes);
    if (!data || data.byteLength < toBytes - fromBytes) return null;
    return data;
  }

  /** Physical file key for sparse mode - the single data file at `cacheKey`. */
  private sparseKey(cacheKey: string): string {
    return cacheKey;
  }

  // ─── Internal ─────────────────────────────────────────

  private async loadManifest(cacheKey: string): Promise<RangeManifest> {
    const data = await this.storage.read(`${cacheKey}${RANGEMAP_SUFFIX}`);
    if (!data) return { ranges: [], fragments: [] };

    try {
      const json = utf8Decode(data);
      const parsed = JSON.parse(json);
      return {
        ranges: parsed.ranges ?? [],
        mode: parsed.mode,
        fragments: parsed.fragments ?? [],
        segments: parsed.segments,
        segmentSize: parsed.segmentSize,
        totalSize: parsed.totalSize,
        contentType: parsed.contentType,
        signedUrl: parsed.signedUrl,
        signedUrlExpiresAt: parsed.signedUrlExpiresAt,
        resolverScope: parsed.resolverScope,
      };
    } catch (err) {
      // Recovered, but not harmless: the coverage we had recorded is gone, so
      // already-downloaded bytes will be fetched again.
      this.log.warn("storage.corrupt", {
        cacheKey: cacheKey,
        reason: "range-manifest-unreadable",
        error: asError(err),
        message: "starting with empty coverage; cached ranges for this key will be re-downloaded",
      });
      return { ranges: [], fragments: [] };
    }
  }

  private async saveManifest(cacheKey: string, manifest: RangeManifest): Promise<void> {
    const json = JSON.stringify(manifest);
    const data = utf8Encode(json).buffer as ArrayBuffer;
    await this.storage.write(`${cacheKey}${RANGEMAP_SUFFIX}`, data);
  }
}

/** Copy a (possibly offset) view into a standalone ArrayBuffer. */
function toArrayBuffer(view: Uint8Array): ArrayBuffer {
  if (view.byteOffset === 0 && view.byteLength === view.buffer.byteLength) {
    return view.buffer as ArrayBuffer;
  }
  return view.slice().buffer as ArrayBuffer;
}
