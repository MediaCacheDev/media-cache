import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("tee-buffer");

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

  constructor(config: TeeBufferConfig = {}) {
    this.defaultCapacity = config.defaultCapacity ?? DEFAULT_CAPACITY;
  }

  /**
   * Change the capacity for a specific key.
   * Existing buffered data is preserved up to the new capacity.
   */
  resize(key: string, newCapacity: number): void {
    const clamped = Math.max(MIN_CAPACITY, Math.min(MAX_CAPACITY, newCapacity));
    const kb = this.buffers.get(key);
    if (!kb) {
      this.buffers.set(key, {
        data: new Uint8Array(clamped),
        capacity: clamped,
        bufStart: 0,
        bufLen: 0,
      });
      log.debug(`Tee resized for "${key}": ${(clamped / 1024 / 1024).toFixed(1)} MB (new)`);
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
    log.debug(`Tee resized for "${key}": ${(clamped / 1024 / 1024).toFixed(1)} MB`);
  }

  /**
   * Write data at `offset` into the tee for `key`.
   * Only contiguous or overlapping appends are kept; gaps reset the window.
   */
  write(key: string, offset: number, data: ArrayBuffer): void {
    const src = new Uint8Array(data);
    if (src.length === 0) return;

    let kb = this.buffers.get(key);
    if (!kb) {
      const cap = this.defaultCapacity;
      kb = {
        data: new Uint8Array(cap),
        capacity: cap,
        bufStart: 0,
        bufLen: 0,
      };
      this.buffers.set(key, kb);
    }

    if (kb.bufLen === 0) {
      kb.bufStart = offset;
      const toCopy = Math.min(src.length, kb.capacity);
      kb.data.set(src.subarray(0, toCopy));
      kb.bufLen = toCopy;
      return;
    }

    const bufEnd = kb.bufStart + kb.bufLen;

    // Gap — reset
    if (offset > bufEnd) {
      kb.bufStart = offset;
      kb.bufLen = 0;
      const toCopy = Math.min(src.length, kb.capacity);
      kb.data.set(src.subarray(0, toCopy));
      kb.bufLen = toCopy;
      return;
    }

    // Already covered
    if (offset + src.length <= bufEnd) return;

    // Append the new tail bytes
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
  }

  /**
   * Read bytes [start, end) from the tee for `key`.
   * Returns the data if the full range is buffered, otherwise null.
   */
  read(key: string, start: number, end: number): ArrayBuffer | null {
    const kb = this.buffers.get(key);
    if (!kb || kb.bufLen === 0) return null;
    const bufEnd = kb.bufStart + kb.bufLen;
    if (start < kb.bufStart || end > bufEnd) return null;
    const off = start - kb.bufStart;
    return kb.data.slice(off, off + (end - start)).buffer as ArrayBuffer;
  }

  /**
   * Reset (discard) the buffer for `key`, e.g. after a seek.
   */
  reset(key: string): void {
    const kb = this.buffers.get(key);
    if (kb) {
      kb.bufStart = 0;
      kb.bufLen = 0;
    }
  }

  /**
   * Remove the buffer for `key` entirely, freeing memory.
   */
  clear(key: string): void {
    this.buffers.delete(key);
  }

  /**
   * Get current capacity for a key (or default if key not yet seen).
   */
  getCapacity(key: string): number {
    return this.buffers.get(key)?.capacity ?? this.defaultCapacity;
  }

  /**
   * Get the buffered byte window for a key, or null if nothing is buffered.
   */
  getBufferedWindow(key: string): { start: number; end: number } | null {
    const kb = this.buffers.get(key);
    if (!kb || kb.bufLen === 0) return null;
    return { start: kb.bufStart, end: kb.bufStart + kb.bufLen };
  }
}
