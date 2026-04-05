import type { StorageAdapter, ByteRange } from "./types.js";
import { RangeMap } from "./range-map.js";
import type { TeeBuffer } from "./tee-buffer.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("range-store");

const RANGE_PREFIX = ":range:";
const RANGEMAP_SUFFIX = ":rangemap";

/**
 * Range-aware storage layer built on top of any StorageAdapter.
 *
 * Each byte range is stored as a separate key: `${key}:range:${start}-${end}`
 * The range index is stored at: `${key}:rangemap`
 *
 * This enables partial downloads — fetch only the bytes you need,
 * store them as fragments, assemble on demand.
 *
 * When an optional {@link TeeBuffer} is provided, recently-written data is
 * also held in RAM so that reads immediately following writes avoid a
 * storage round-trip (e.g. IndexedDB or disk).
 */
export class RangeStore {
  private tee?: TeeBuffer;

  constructor(private storage: StorageAdapter, tee?: TeeBuffer) {
    this.tee = tee;
  }

  /**
   * Write a byte range for a resource.
   * If a TeeBuffer is attached, the data is also kept in RAM for fast reads.
   */
  async writeRange(
    key: string,
    start: number,
    data: ArrayBuffer
  ): Promise<void> {
    const end = start + data.byteLength;
    const rangeKey = `${key}${RANGE_PREFIX}${start}-${end}`;
    await this.storage.write(rangeKey, data);

    this.tee?.write(key, start, data);

    const map = await this.loadRangeMap(key);
    map.add(start, end);
    await this.saveRangeMap(key, map);
  }

  /**
   * Read bytes [start, end) for a resource.
   * Checks the in-memory TeeBuffer first to avoid a storage round-trip.
   * Returns null if the requested range is not fully cached.
   */
  async readRange(
    key: string,
    start: number,
    end: number
  ): Promise<ArrayBuffer | null> {
    // Fast path: TeeBuffer hit (no async I/O)
    const teeHit = this.tee?.read(key, start, end);
    if (teeHit) return teeHit;

    const map = await this.loadRangeMap(key);
    if (!map.contains(start, end)) return null;

    // Find all stored range segments that overlap [start, end)
    const rangeKeys = await this.findOverlappingRangeKeys(key, start, end);
    if (rangeKeys.length === 0) return null;

    const result = new Uint8Array(end - start);

    for (const rk of rangeKeys) {
      const data = await this.storage.read(rk.storageKey);
      if (!data) return null;

      const srcView = new Uint8Array(data);
      const copyStart = Math.max(start, rk.start) - rk.start;
      const copyEnd = Math.min(end, rk.end) - rk.start;
      const destOffset = Math.max(start, rk.start) - start;

      result.set(srcView.subarray(copyStart, copyEnd), destOffset);
    }

    return result.buffer as ArrayBuffer;
  }

  /**
   * Get the RangeMap tracking which bytes are cached.
   */
  async getRangeMap(key: string): Promise<RangeMap> {
    return this.loadRangeMap(key);
  }

  /**
   * Get which sub-ranges of [start, end) are missing (need fetching).
   */
  async getMissing(
    key: string,
    start: number,
    end: number
  ): Promise<ByteRange[]> {
    const map = await this.loadRangeMap(key);
    return map.getMissing(start, end);
  }

  /**
   * Check if the full file is cached (given known total size).
   */
  async isComplete(key: string, totalSize: number): Promise<boolean> {
    const map = await this.loadRangeMap(key);
    return map.contains(0, totalSize);
  }

  /**
   * Assemble all cached ranges into a single contiguous ArrayBuffer.
   * Returns null if there are gaps (the file is incomplete).
   */
  async assembleFile(
    key: string,
    totalSize: number
  ): Promise<ArrayBuffer | null> {
    return this.readRange(key, 0, totalSize);
  }

  /**
   * Get total cached bytes for a resource.
   */
  async getCachedBytes(key: string): Promise<number> {
    const map = await this.loadRangeMap(key);
    return map.getTotalBytes();
  }

  /**
   * Delete a single range [start, end) for a resource and update the rangemap.
   * Used by eviction to remove individual video chunks.
   */
  async deleteRange(key: string, start: number, end: number): Promise<void> {
    const rangeKey = `${key}${RANGE_PREFIX}${start}-${end}`;
    await this.storage.delete(rangeKey);

    const map = await this.loadRangeMap(key);
    map.remove(start, end);
    await this.saveRangeMap(key, map);
  }

  /**
   * Delete all range data for a resource.
   */
  async deleteAll(key: string): Promise<void> {
    const rangeKeys = await this.storage.listKeys(`${key}${RANGE_PREFIX}`);
    for (const rk of rangeKeys) {
      await this.storage.delete(rk);
    }
    await this.storage.delete(`${key}${RANGEMAP_SUFFIX}`);
  }

  /**
   * Set the read cursor (playhead position) for a key, activating hot-zone
   * filtering in the TeeBuffer. Only data near this position will be kept
   * in memory; background downloads far from the cursor are ignored.
   */
  setReadCursor(key: string, offset: number): void {
    this.tee?.setReadCursor(key, offset);
  }

  /**
   * Reset (discard) the in-memory tee data for a key, e.g. after a seek.
   */
  resetTee(key: string): void {
    this.tee?.reset(key);
  }

  /**
   * Access the underlying TeeBuffer (if any), e.g. to resize after
   * discovering video bitrate.
   */
  getTeeBuffer(): TeeBuffer | undefined {
    return this.tee;
  }

  // ─── Internal ─────────────────────────────────────────

  private async loadRangeMap(key: string): Promise<RangeMap> {
    const data = await this.storage.read(`${key}${RANGEMAP_SUFFIX}`);
    if (!data) return new RangeMap();

    try {
      const json = new TextDecoder().decode(data);
      const ranges: ByteRange[] = JSON.parse(json);
      return RangeMap.fromJSON(ranges);
    } catch (err) {
      log.warn("Corrupt range map for", key, "— starting fresh:", String(err));
      return new RangeMap();
    }
  }

  private async saveRangeMap(key: string, map: RangeMap): Promise<void> {
    const json = JSON.stringify(map.toJSON());
    const data = new TextEncoder().encode(json).buffer as ArrayBuffer;
    await this.storage.write(`${key}${RANGEMAP_SUFFIX}`, data);
  }

  private async findOverlappingRangeKeys(
    key: string,
    start: number,
    end: number
  ): Promise<Array<{ storageKey: string; start: number; end: number }>> {
    const allKeys = await this.storage.listKeys(`${key}${RANGE_PREFIX}`);
    const results: Array<{ storageKey: string; start: number; end: number }> = [];

    for (const sk of allKeys) {
      const rangePart = sk.slice(sk.lastIndexOf(RANGE_PREFIX) + RANGE_PREFIX.length);
      const [startStr, endStr] = rangePart.split("-");
      const rStart = parseInt(startStr, 10);
      const rEnd = parseInt(endStr, 10);

      if (isNaN(rStart) || isNaN(rEnd)) continue;

      // Check overlap
      if (rStart < end && rEnd > start) {
        results.push({ storageKey: sk, start: rStart, end: rEnd });
      }
    }

    results.sort((a, b) => a.start - b.start);
    return results;
  }
}
