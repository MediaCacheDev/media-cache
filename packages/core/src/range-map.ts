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
        this.add(r.start, r.end);
      }
    }
  }

  /**
   * Record that bytes [start, end) are now cached.
   * Merges with any adjacent or overlapping existing ranges.
   */
  add(start: number, end: number): void {
    if (start >= end) return;

    const newRange: ByteRange = { start, end };
    const merged: ByteRange[] = [];
    let inserted = false;

    for (const existing of this.ranges) {
      if (existing.end < newRange.start) {
        merged.push(existing);
      } else if (existing.start > newRange.end) {
        if (!inserted) {
          merged.push(newRange);
          inserted = true;
        }
        merged.push(existing);
      } else {
        // Overlapping or adjacent — absorb into newRange
        newRange.start = Math.min(newRange.start, existing.start);
        newRange.end = Math.max(newRange.end, existing.end);
      }
    }

    if (!inserted) {
      merged.push(newRange);
    }

    this.ranges = merged;
  }

  /**
   * Remove bytes [start, end) from the map.
   */
  remove(start: number, end: number): void {
    if (start >= end) return;

    const result: ByteRange[] = [];
    for (const r of this.ranges) {
      if (r.end <= start || r.start >= end) {
        result.push(r);
      } else {
        if (r.start < start) {
          result.push({ start: r.start, end: start });
        }
        if (r.end > end) {
          result.push({ start: end, end: r.end });
        }
      }
    }
    this.ranges = result;
  }

  /**
   * Check if the entire range [start, end) is fully covered.
   */
  contains(start: number, end: number): boolean {
    for (const r of this.ranges) {
      if (r.start <= start && r.end >= end) return true;
    }
    return false;
  }

  /**
   * Check if any part of [start, end) overlaps with cached ranges.
   */
  overlaps(start: number, end: number): boolean {
    for (const r of this.ranges) {
      if (r.start < end && r.end > start) return true;
    }
    return false;
  }

  /**
   * Given a desired range [start, end), return the sub-ranges that are NOT cached.
   * These are the gaps that need to be fetched from the network.
   */
  getMissing(start: number, end: number): ByteRange[] {
    const missing: ByteRange[] = [];
    let cursor = start;

    for (const r of this.ranges) {
      if (r.start >= end) break;
      if (r.end <= cursor) continue;

      if (r.start > cursor) {
        missing.push({ start: cursor, end: Math.min(r.start, end) });
      }
      cursor = Math.max(cursor, r.end);
    }

    if (cursor < end) {
      missing.push({ start: cursor, end });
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
      total += r.end - r.start;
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
