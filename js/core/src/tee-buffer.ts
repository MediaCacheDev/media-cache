import { silentLog, type Log } from "./logging/index.js";
import type { ByteRange } from "./types.js";

const DEFAULT_CAPACITY = 2 * 1024 * 1024; // 2 MB
const MIN_CAPACITY = 512 * 1024;           // 512 KB
const MAX_CAPACITY = 32 * 1024 * 1024;     // 32 MB
const DEFAULT_TEE_SECONDS = 4;

export interface TeeBufferConfig {
  /** Default per-key capacity in bytes (default: 2 MB). */
  defaultCapacity?: number;
}

/**
 * Compute an ideal tee buffer capacity based on a video's bitrate.
 *
 * Returns a byte count that holds `teeSeconds` of video data,
 * clamped between `minCapacity` and `maxCapacity`.
 */
export function computeTeeCapacity(
  totalSize: number,
  durationMs: number,
  opts?: {
    /** Seconds of video to buffer (default 4). */
    teeSeconds?: number;
    /** Floor in bytes (default 512 KB). */
    minCapacity?: number;
    /** Ceiling in bytes (default 32 MB). */
    maxCapacity?: number;
  }
): number {
  if (durationMs <= 0 || totalSize <= 0) return opts?.minCapacity ?? MIN_CAPACITY;
  const teeSeconds = opts?.teeSeconds ?? DEFAULT_TEE_SECONDS;
  const minCap = opts?.minCapacity ?? MIN_CAPACITY;
  const maxCap = opts?.maxCapacity ?? MAX_CAPACITY;
  const bytesPerMs = totalSize / durationMs;
  const ideal = Math.ceil(bytesPerMs * teeSeconds * 1000);
  return Math.max(minCap, Math.min(maxCap, ideal));
}

interface KeyBuffer {
  data: Uint8Array;
  capacity: number;
  /** Byte offset corresponding to data[0]. */
  bufStart: number;
  /** Valid bytes currently stored. */
  bufLen: number;
  /** Start of the hot zone (set by setReadCursor). */
  hotStart: number;
  /** Whether hot-zone filtering is active for this key. */
  hotZoneActive: boolean;
}

/**
 * Per-key in-memory sliding-window buffer.
 *
 * Sits between network writes and storage reads so that freshly downloaded
 * data can be consumed without a storage round-trip.  Mirrors the C++
 * `TeeBuffer` in libmediacache.
 *
 * The buffer is key-scoped: each cache key gets its own independent window.
 * Data is appended in order; when the window is full, the oldest bytes are
 * evicted. Reads that fall entirely within the window return synchronously
 * from RAM; otherwise they fall through to the underlying storage adapter.
 */
export class TeeBuffer {
  private defaultCapacity: number;
  private buffers = new Map<string, KeyBuffer>();

  constructor(
    config: TeeBufferConfig = {},
    private readonly log: Log = silentLog,
  ) {
    this.defaultCapacity = config.defaultCapacity ?? DEFAULT_CAPACITY;
  }

  /**
   * Change the capacity for a specific key.
   * Existing buffered data is preserved up to the new capacity.
   */
  resize(cacheKey: string, newCapacity: number): void {
    const clamped = Math.max(MIN_CAPACITY, Math.min(MAX_CAPACITY, newCapacity));
    // A window size outside the supported range is quietly replaced, which looks
    // like the setting having no effect - so say which bound was applied.
    if (clamped !== newCapacity) {
      this.log.warn("config.option_downgraded", {
        field: "teeBuffer.capacity",
        reason: clamped > newCapacity ? "below-minimum" : "above-maximum",
        message: `requested ${newCapacity} bytes for "${cacheKey}"; using ${clamped}.`,
      });
    }
    const kb = this.buffers.get(cacheKey);
    if (!kb) {
      this.buffers.set(cacheKey, {
        data: new Uint8Array(clamped),
        capacity: clamped,
        bufStart: 0,
        bufLen: 0,
        hotStart: 0,
        hotZoneActive: false,
      });
      this.log.debug("video.tee_resized", { cacheKey: cacheKey, bytes: clamped, reason: "created" });
      return;
    }

    if (clamped === kb.capacity) return;

    const newBuf = new Uint8Array(clamped);
    if (kb.bufLen > 0) {
      const keep = Math.min(kb.bufLen, clamped);
      const skip = kb.bufLen - keep;
      newBuf.set(kb.data.subarray(skip, skip + keep));
      kb.bufStart += skip;
      kb.bufLen = keep;
    }
    kb.data = newBuf;
    kb.capacity = clamped;
    this.log.debug("video.tee_resized", { cacheKey: cacheKey, bytes: clamped, reason: "resized" });
  }

  /**
   * Set the read cursor (playhead position) for a key, activating hot-zone
   * filtering. After this call, only writes within `[offset, offset + capacity)`
   * are buffered; writes outside the hot zone are silently ignored.
   *
   * Mirrors C++ `TeeBuffer::setReadCursor`.
   */
  setReadCursor(cacheKey: string, offset: number): void {
    let kb = this.buffers.get(cacheKey);
    if (!kb) {
      const cap = this.defaultCapacity;
      kb = {
        data: new Uint8Array(cap),
        capacity: cap,
        bufStart: 0,
        bufLen: 0,
        hotStart: offset,
        hotZoneActive: true,
      };
      this.buffers.set(cacheKey, kb);
      return;
    }

    kb.hotStart = offset;
    kb.hotZoneActive = true;

    if (kb.data.length === 0) {
      kb.data = new Uint8Array(kb.capacity);
    }

    const bufEnd = kb.bufStart + kb.bufLen;

    if (offset >= bufEnd && kb.bufLen > 0) {
      kb.bufStart = offset;
      kb.bufLen = 0;
    }

    if (offset > kb.bufStart && kb.bufLen > 0) {
      const skip = offset - kb.bufStart;
      if (skip >= kb.bufLen) {
        kb.bufStart = offset;
        kb.bufLen = 0;
      } else {
        kb.data.copyWithin(0, skip, kb.bufLen);
        kb.bufStart += skip;
        kb.bufLen -= skip;
      }
    }
  }

  /**
   * Write data at `offset` into the tee for `cacheKey`.
   *
   * When hot-zone filtering is active (after `setReadCursor`), only data
   * overlapping `[hotStart, hotStart + capacity)` is buffered. Data outside
   * the hot zone is silently ignored and the method returns `false`.
   *
   * When hot-zone filtering is NOT active (legacy mode), all writes are
   * accepted with a sliding window, matching the original behavior.
   *
   * Returns `true` if data was buffered, `false` otherwise.
   */
  write(cacheKey: string, offset: number, data: ArrayBuffer): boolean {
    const src = new Uint8Array(data);
    if (src.length === 0) return false;

    let kb = this.buffers.get(cacheKey);
    if (!kb) {
      const cap = this.defaultCapacity;
      kb = {
        data: new Uint8Array(cap),
        capacity: cap,
        bufStart: 0,
        bufLen: 0,
        hotStart: 0,
        hotZoneActive: false,
      };
      this.buffers.set(cacheKey, kb);
    }

    if (kb.hotZoneActive) {
      return this.writeHotZone(kb, offset, src);
    }
    return this.writeLegacy(kb, offset, src);
  }

  /** Hot-zone write - clips data to [hotStart, hotStart + capacity). */
  private writeHotZone(kb: KeyBuffer, offset: number, src: Uint8Array): boolean {
    const cap = kb.capacity;
    const hotEnd = kb.hotStart + cap;
    const writeEnd = offset + src.length;

    if (offset >= hotEnd || writeEnd <= kb.hotStart) {
      return false;
    }

    const clippedStart = Math.max(offset, kb.hotStart);
    const clippedEnd = Math.min(writeEnd, hotEnd);
    const clipOffset = clippedStart - offset;
    const clipLen = clippedEnd - clippedStart;

    if (kb.bufLen === 0) {
      kb.bufStart = clippedStart;
      const toCopy = Math.min(clipLen, cap);
      kb.data.set(src.subarray(clipOffset, clipOffset + toCopy));
      kb.bufLen = toCopy;
      return true;
    }

    const bufEnd = kb.bufStart + kb.bufLen;

    if (clippedStart > bufEnd) {
      kb.bufStart = clippedStart;
      kb.bufLen = 0;
    }

    if (clippedEnd <= kb.bufStart + kb.bufLen) {
      return true;
    }

    const newStart = Math.max(clippedStart, kb.bufStart + kb.bufLen);
    const appendOffset = newStart - offset;
    const appendLen = clippedEnd - newStart;
    const spaceNeeded = kb.bufLen + appendLen;

    if (spaceNeeded > cap) {
      const evict = spaceNeeded - cap;
      if (evict >= kb.bufLen) {
        kb.bufStart = newStart;
        kb.bufLen = 0;
      } else {
        kb.data.copyWithin(0, evict, kb.bufLen);
        kb.bufStart += evict;
        kb.bufLen -= evict;
      }
    }

    kb.data.set(src.subarray(appendOffset, appendOffset + appendLen), kb.bufLen);
    kb.bufLen += appendLen;
    return true;
  }

  /** Sliding-window write - accepts all writes; used when the hot-zone optimisation isn't active. */
  private writeLegacy(kb: KeyBuffer, offset: number, src: Uint8Array): boolean {
    if (kb.bufLen === 0) {
      kb.bufStart = offset;
      const toCopy = Math.min(src.length, kb.capacity);
      kb.data.set(src.subarray(0, toCopy));
      kb.bufLen = toCopy;
      return true;
    }

    const bufEnd = kb.bufStart + kb.bufLen;

    if (offset > bufEnd) {
      kb.bufStart = offset;
      kb.bufLen = 0;
      const toCopy = Math.min(src.length, kb.capacity);
      kb.data.set(src.subarray(0, toCopy));
      kb.bufLen = toCopy;
      return true;
    }

    if (offset + src.length <= bufEnd) return true;

    const newStart = Math.max(offset, bufEnd);
    const appendOff = newStart - offset;
    const appendLen = offset + src.length - newStart;
    const spaceNeeded = kb.bufLen + appendLen;

    if (spaceNeeded > kb.capacity) {
      const evict = spaceNeeded - kb.capacity;
      if (evict >= kb.bufLen) {
        kb.bufStart = newStart;
        kb.bufLen = 0;
      } else {
        kb.data.copyWithin(0, evict, kb.bufLen);
        kb.bufStart += evict;
        kb.bufLen -= evict;
      }
    }

    kb.data.set(src.subarray(appendOff, appendOff + appendLen), kb.bufLen);
    kb.bufLen += appendLen;
    return true;
  }

  /**
   * Read bytes [fromBytes, toBytes) from the tee for `cacheKey`.
   * Returns the data if the full range is buffered, otherwise null.
   */
  read(cacheKey: string, fromBytes: number, toBytes: number): ArrayBuffer | null {
    const kb = this.buffers.get(cacheKey);
    if (!kb || kb.bufLen === 0) return null;
    const bufEnd = kb.bufStart + kb.bufLen;
    if (fromBytes < kb.bufStart || toBytes > bufEnd) return null;
    const off = fromBytes - kb.bufStart;
    return kb.data.slice(off, off + (toBytes - fromBytes)).buffer as ArrayBuffer;
  }

  /**
   * Reset (discard) the buffer for `cacheKey`, e.g. after a seek.
   * Clears hot-zone filtering so the key reverts to legacy mode.
   */
  reset(cacheKey: string): void {
    const kb = this.buffers.get(cacheKey);
    if (kb) {
      kb.bufStart = 0;
      kb.bufLen = 0;
      kb.hotZoneActive = false;
    }
  }

  /**
   * Remove the buffer for `cacheKey` entirely, freeing memory.
   */
  clear(cacheKey: string): void {
    this.buffers.delete(cacheKey);
  }

  /**
   * Get current capacity for a key (or default if key not yet seen).
   */
  getCapacity(cacheKey: string): number {
    return this.buffers.get(cacheKey)?.capacity ?? this.defaultCapacity;
  }

  /**
   * Get the buffered byte window for a key, or null if nothing is buffered.
   */
  getBufferedWindow(cacheKey: string): ByteRange | null {
    const kb = this.buffers.get(cacheKey);
    if (!kb || kb.bufLen === 0) return null;
    return { fromBytes: kb.bufStart, toBytes: kb.bufStart + kb.bufLen };
  }
}
