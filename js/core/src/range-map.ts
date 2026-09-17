import type { ByteRange } from "./types.js";

/**
 * A sorted, non-overlapping collection of byte ranges.
 * Tracks which portions of a resource are cached, merging adjacent/overlapping
 * ranges automatically. The backbone of partial range caching.
 */
export class RangeMap {
  private ranges: ByteRange[] = [];

  constructor(initial?: ByteRange[]) {
    if (initial) {
      for (const r of initial) {
        this.add(r.fromBytes, r.toBytes);
      }
    }
  }

  /**
   * Record that bytes [fromBytes, toBytes) are now cached.
   * Merges with any adjacent or overlapping existing ranges.
   */
  add(fromBytes: number, toBytes: number): void {
    if (fromBytes >= toBytes) return;

    const newRange: ByteRange = { fromBytes, toBytes };
    const merged: ByteRange[] = [];
    let inserted = false;

    for (const existing of this.ranges) {
      if (existing.toBytes < newRange.fromBytes) {
        merged.push(existing);
      } else if (existing.fromBytes > newRange.toBytes) {
        if (!inserted) {
          merged.push(newRange);
          inserted = true;
        }
        merged.push(existing);
      } else {
        // Overlapping or adjacent - absorb into newRange
        newRange.fromBytes = Math.min(newRange.fromBytes, existing.fromBytes);
        newRange.toBytes = Math.max(newRange.toBytes, existing.toBytes);
      }
    }

    if (!inserted) {
      merged.push(newRange);
    }

    this.ranges = merged;
  }

  /**
   * Remove bytes [fromBytes, toBytes) from the map.
   */
  remove(fromBytes: number, toBytes: number): void {
    if (fromBytes >= toBytes) return;

    const result: ByteRange[] = [];
    for (const r of this.ranges) {
      if (r.toBytes <= fromBytes || r.fromBytes >= toBytes) {
        result.push(r);
      } else {
        if (r.fromBytes < fromBytes) {
          result.push({ fromBytes: r.fromBytes, toBytes: fromBytes });
        }
        if (r.toBytes > toBytes) {
          result.push({ fromBytes: toBytes, toBytes: r.toBytes });
        }
      }
    }
    this.ranges = result;
  }

  /**
   * Check if the entire range [fromBytes, toBytes) is fully covered.
   */
  contains(fromBytes: number, toBytes: number): boolean {
    for (const r of this.ranges) {
      if (r.fromBytes <= fromBytes && r.toBytes >= toBytes) return true;
    }
    return false;
  }

  /**
   * Check if any part of [fromBytes, toBytes) overlaps with cached ranges.
   */
  overlaps(fromBytes: number, toBytes: number): boolean {
    for (const r of this.ranges) {
      if (r.fromBytes < toBytes && r.toBytes > fromBytes) return true;
    }
    return false;
  }

  /**
   * Given a desired range [fromBytes, toBytes), return the sub-ranges that are NOT cached.
   * These are the gaps that need to be fetched from the network.
   */
  getMissing(fromBytes: number, toBytes: number): ByteRange[] {
    const missing: ByteRange[] = [];
    let cursor = fromBytes;

    for (const r of this.ranges) {
      if (r.fromBytes >= toBytes) break;
      if (r.toBytes <= cursor) continue;

      if (r.fromBytes > cursor) {
        missing.push({ fromBytes: cursor, toBytes: Math.min(r.fromBytes, toBytes) });
      }
      cursor = Math.max(cursor, r.toBytes);
    }

    if (cursor < toBytes) {
      missing.push({ fromBytes: cursor, toBytes });
    }

    return missing;
  }

  /**
   * Return all cached ranges (sorted, non-overlapping).
   */
  getAll(): ByteRange[] {
    return this.ranges.map((r) => ({ ...r }));
  }

  /**
   * Total number of cached bytes.
   */
  getTotalBytes(): number {
    let total = 0;
    for (const r of this.ranges) {
      total += r.toBytes - r.fromBytes;
    }
    return total;
  }

  /**
   * Percentage cached relative to a known total size.
   */
  getPercent(totalSize: number): number {
    if (totalSize <= 0) return 0;
    return Math.min(1, this.getTotalBytes() / totalSize);
  }

  /**
   * True if no ranges are cached.
   */
  isEmpty(): boolean {
    return this.ranges.length === 0;
  }

  /**
   * Number of disjoint cached regions.
   */
  get count(): number {
    return this.ranges.length;
  }

  /**
   * Serialize to a plain array for persistence.
   */
  toJSON(): ByteRange[] {
    return this.getAll();
  }

  /**
   * Restore from serialized data.
   */
  static fromJSON(data: ByteRange[]): RangeMap {
    const map = new RangeMap();
    map.ranges = data.map((r) => ({ ...r }));
    return map;
  }
}
