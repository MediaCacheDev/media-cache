/**
 * Minimal ISO BMFF (MP4/MOV) box parser.
 *
 * Parses just enough of the container structure to:
 * 1. Detect moov atom position (before or after mdat)
 * 2. Extract keyframe index (sync sample table) from moov
 * 3. Map time offsets to byte offsets for keyframe-aligned seeking
 *
 * Does NOT decode video/audio. The player handles that.
 */

import type { ByteRange } from "../types.js";

// ─── Box Layout Types ──────────────────────────────────────────

export interface Mp4Box {
  type: string;
  offset: number;
  size: number;
  headerSize: number;
}

export interface Mp4Layout {
  ftyp: Mp4Box | null;
  moov: Mp4Box | null;
  mdat: Mp4Box | null;
  boxes: Mp4Box[];
  moovFirst: boolean;
}

export interface KeyframeEntry {
  sampleIndex: number;
  timeMs: number;
  byteOffset: number;
}

export interface StscEntry {
  firstChunk: number;
  samplesPerChunk: number;
  sampleDescriptionIndex: number;
}

export interface CttsEntry {
  count: number;
  offset: number;
}

export interface Mp4TrackInfo {
  trackId: number;
  handlerType: string;
  timescale: number;
  duration: number;
  sampleCount: number;
  keyframes: KeyframeEntry[];
  sampleSizes: number[];
  chunkOffsets: number[];
  stscEntries: StscEntry[];
  cttsEntries: CttsEntry[];
  timeEntries: Array<{ count: number; delta: number }>;
}

// ─── Top-Level Box Scanning ────────────────────────────────────

/**
 * Scan the top-level boxes of an MP4 file from a data buffer.
 * Only needs the first several KB to find ftyp/moov/mdat positions.
 * For files where moov is at the end, you may need to fetch more
 * or use the totalSize to know where moov starts.
 */
export function scanTopLevelBoxes(data: ArrayBuffer): Mp4Box[] {
  const view = new DataView(data);
  const boxes: Mp4Box[] = [];
  let offset = 0;

  while (offset < data.byteLength - 8) {
    let size = view.getUint32(offset);
    const type = readBoxType(view, offset + 4);
    let headerSize = 8;

    if (size === 1) {
      // 64-bit extended size
      if (offset + 16 > data.byteLength) break;
      const hi = view.getUint32(offset + 8);
      const lo = view.getUint32(offset + 12);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size === 0) {
      // Box extends to end of file
      size = data.byteLength - offset;
    }

    if (size < headerSize) break;

    boxes.push({ type, offset, size, headerSize });

    offset += size;
  }

  return boxes;
}

/**
 * Determine the layout of an MP4 file: where moov and mdat are.
 */
export function detectLayout(data: ArrayBuffer): Mp4Layout {
  const boxes = scanTopLevelBoxes(data);

  let ftyp: Mp4Box | null = null;
  let moov: Mp4Box | null = null;
  let mdat: Mp4Box | null = null;

  for (const box of boxes) {
    switch (box.type) {
      case "ftyp": ftyp = box; break;
      case "moov": moov = box; break;
      case "mdat": mdat = box; break;
    }
  }

  const moovFirst = moov !== null && mdat !== null
    ? moov.offset < mdat.offset
    : true;

  return { ftyp, moov, mdat, boxes, moovFirst };
}

/**
 * Check if the file is "fast-start" (moov before mdat).
 * Requires at least the first ~32KB to reliably detect.
 */
export function isFastStart(data: ArrayBuffer): boolean {
  return detectLayout(data).moovFirst;
}

// ─── Moov Parsing ──────────────────────────────────────────────

/**
 * Parse the moov atom to extract track information including
 * keyframe index and sample-to-byte mapping.
 *
 * Expects the full moov atom data (starting from moov box header).
 */
export function parseMoov(
  moovData: ArrayBuffer,
  moovOffset: number = 0
): Mp4TrackInfo[] {
  const tracks: Mp4TrackInfo[] = [];

  // Skip the moov box header to scan its children.
  // The header is 8 bytes normally, or 16 bytes with 64-bit extended size.
  let headerSize = 8;
  if (moovData.byteLength >= 4) {
    const view = new DataView(moovData);
    if (view.getUint32(0) === 1) headerSize = 16;
  }

  const moovChildren = parseContainerBox(moovData, headerSize);

  for (const child of moovChildren) {
    if (child.type === "trak") {
      const track = parseTrak(moovData, child, moovOffset);
      if (track) tracks.push(track);
    }
  }

  return tracks;
}

/**
 * Detect whether a `moov` atom declares movie fragments — i.e. contains an
 * `mvex` (movie extends) box. A fragmented MP4 (fMP4) carries its media as a
 * sequence of `moof + mdat` pairs after `moov`, with an empty `stbl` sample
 * table in `moov`, so it must NOT go through the (non-fragmented) transmuxer:
 * `ftyp + moov` is already a valid MSE init segment and the `moof+mdat` pairs
 * are already valid media segments. The presence of `mvex` is the definitive,
 * early signal (it sits in `moov`, before any fragment).
 *
 * Expects the full `moov` atom data (starting from the `moov` box header), the
 * same buffer shape `parseMoov` receives.
 */
export function moovHasMvex(moovData: ArrayBuffer): boolean {
  if (moovData.byteLength < 8) return false;
  let headerSize = 8;
  const view = new DataView(moovData);
  if (moovData.byteLength >= 4 && view.getUint32(0) === 1) headerSize = 16;
  const children = parseContainerBox(moovData, headerSize);
  return children.some((c) => c.type === "mvex");
}

function parseTrak(
  data: ArrayBuffer,
  trakBox: Mp4Box,
  fileOffset: number
): Mp4TrackInfo | null {
  const trakChildren = parseContainerBox(
    data,
    trakBox.offset + trakBox.headerSize,
    trakBox.offset + trakBox.size
  );

  let tkhd: Mp4Box | null = null;
  let mdia: Mp4Box | null = null;
  for (const c of trakChildren) {
    if (c.type === "tkhd") tkhd = c;
    if (c.type === "mdia") mdia = c;
  }
  if (!mdia) return null;

  const trackId = tkhd ? parseTkhd(data, tkhd) : 0;

  const mdiaChildren = parseContainerBox(
    data,
    mdia.offset + mdia.headerSize,
    mdia.offset + mdia.size
  );

  let mdhd: Mp4Box | null = null;
  let hdlr: Mp4Box | null = null;
  let minf: Mp4Box | null = null;
  for (const c of mdiaChildren) {
    if (c.type === "mdhd") mdhd = c;
    if (c.type === "hdlr") hdlr = c;
    if (c.type === "minf") minf = c;
  }

  let timescale = 1000;
  let duration = 0;
  if (mdhd) {
    const result = parseMdhd(data, mdhd);
    timescale = result.timescale;
    duration = result.duration;
  }

  const handlerType = hdlr ? parseHdlr(data, hdlr) : "unkn";

  if (!minf) return null;

  const minfChildren = parseContainerBox(
    data,
    minf.offset + minf.headerSize,
    minf.offset + minf.size
  );

  let stbl: Mp4Box | null = null;
  for (const c of minfChildren) {
    if (c.type === "stbl") { stbl = c; break; }
  }
  if (!stbl) return null;

  const stblChildren = parseContainerBox(
    data,
    stbl.offset + stbl.headerSize,
    stbl.offset + stbl.size
  );

  let stss: Mp4Box | null = null;
  let stsz: Mp4Box | null = null;
  let stco: Mp4Box | null = null;
  let co64: Mp4Box | null = null;
  let stts: Mp4Box | null = null;
  let stsc: Mp4Box | null = null;
  let ctts: Mp4Box | null = null;

  for (const c of stblChildren) {
    switch (c.type) {
      case "stss": stss = c; break;
      case "stsz": stsz = c; break;
      case "stco": stco = c; break;
      case "co64": co64 = c; break;
      case "stts": stts = c; break;
      case "stsc": stsc = c; break;
      case "ctts": ctts = c; break;
    }
  }

  const sampleSizes = stsz ? parseStszBox(data, stsz) : [];
  const chunkOffsets = co64
    ? parseCo64Box(data, co64)
    : stco ? parseStcoBox(data, stco) : [];
  const syncSamples = stss ? parseStssBox(data, stss) : [];
  const timeEntries = stts ? parseSttsBox(data, stts) : [];
  const stscEntries = stsc ? parseStscBox(data, stsc) : [];
  const cttsEntries = ctts ? parseCttsBox(data, ctts) : [];

  const keyframes: KeyframeEntry[] = [];
  for (const sampleIndex of syncSamples) {
    const timeMs = sampleIndexToTimeMs(sampleIndex, timeEntries, timescale);
    const byteOffset = estimateByteOffset(sampleIndex, sampleSizes, chunkOffsets);
    keyframes.push({ sampleIndex, timeMs, byteOffset });
  }

  return {
    trackId,
    handlerType,
    timescale,
    duration,
    sampleCount: sampleSizes.length,
    keyframes,
    sampleSizes,
    chunkOffsets,
    stscEntries,
    cttsEntries,
    timeEntries,
  };
}

// ─── Individual Box Parsers ────────────────────────────────────

function parseMdhd(
  data: ArrayBuffer,
  box: Mp4Box
): { timescale: number; duration: number } {
  const view = new DataView(data, box.offset + box.headerSize);
  const version = view.getUint8(0);

  if (version === 0) {
    // skip creation_time(4), modification_time(4)
    return {
      timescale: view.getUint32(12),
      duration: view.getUint32(16),
    };
  } else {
    // version 1: 8-byte fields
    return {
      timescale: view.getUint32(20),
      duration: view.getUint32(24) * 0x100000000 + view.getUint32(28),
    };
  }
}

function parseTkhd(data: ArrayBuffer, box: Mp4Box): number {
  const view = new DataView(data, box.offset + box.headerSize);
  const version = view.getUint8(0);
  // v0: version(1)+flags(3) + creation(4) + modification(4) + track_id(4)
  // v1: version(1)+flags(3) + creation(8) + modification(8) + track_id(4)
  return version === 0 ? view.getUint32(12) : view.getUint32(20);
}

function parseHdlr(data: ArrayBuffer, box: Mp4Box): string {
  const view = new DataView(data, box.offset + box.headerSize);
  // version(1)+flags(3) + pre_defined(4) + handler_type(4)
  return readBoxType(view, 8);
}

function parseStscBox(data: ArrayBuffer, box: Mp4Box): StscEntry[] {
  const view = new DataView(data, box.offset + box.headerSize);
  const count = view.getUint32(4);
  const entries: StscEntry[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      firstChunk: view.getUint32(8 + i * 12),
      samplesPerChunk: view.getUint32(8 + i * 12 + 4),
      sampleDescriptionIndex: view.getUint32(8 + i * 12 + 8),
    });
  }
  return entries;
}

function parseCttsBox(data: ArrayBuffer, box: Mp4Box): CttsEntry[] {
  const view = new DataView(data, box.offset + box.headerSize);
  const version = view.getUint8(0);
  const count = view.getUint32(4);
  const entries: CttsEntry[] = [];
  for (let i = 0; i < count; i++) {
    entries.push({
      count: view.getUint32(8 + i * 8),
      offset: version === 0
        ? view.getUint32(8 + i * 8 + 4)
        : view.getInt32(8 + i * 8 + 4),
    });
  }
  return entries;
}

function parseStssBox(data: ArrayBuffer, box: Mp4Box): number[] {
  const view = new DataView(data, box.offset + box.headerSize);
  // version(1) + flags(3) = 4 bytes
  const count = view.getUint32(4);
  const samples: number[] = [];

  for (let i = 0; i < count; i++) {
    samples.push(view.getUint32(8 + i * 4));
  }

  return samples;
}

function parseStszBox(data: ArrayBuffer, box: Mp4Box): number[] {
  const view = new DataView(data, box.offset + box.headerSize);
  // version(1) + flags(3) + sample_size(4) + sample_count(4) = 12 bytes
  const uniformSize = view.getUint32(4);
  const count = view.getUint32(8);
  const sizes: number[] = [];

  if (uniformSize > 0) {
    for (let i = 0; i < count; i++) sizes.push(uniformSize);
  } else {
    for (let i = 0; i < count; i++) {
      sizes.push(view.getUint32(12 + i * 4));
    }
  }

  return sizes;
}

function parseStcoBox(data: ArrayBuffer, box: Mp4Box): number[] {
  const view = new DataView(data, box.offset + box.headerSize);
  const count = view.getUint32(4);
  const offsets: number[] = [];

  for (let i = 0; i < count; i++) {
    offsets.push(view.getUint32(8 + i * 4));
  }

  return offsets;
}

function parseCo64Box(data: ArrayBuffer, box: Mp4Box): number[] {
  const view = new DataView(data, box.offset + box.headerSize);
  const count = view.getUint32(4);
  const offsets: number[] = [];

  for (let i = 0; i < count; i++) {
    const hi = view.getUint32(8 + i * 8);
    const lo = view.getUint32(8 + i * 8 + 4);
    offsets.push(hi * 0x100000000 + lo);
  }

  return offsets;
}

function parseSttsBox(
  data: ArrayBuffer,
  box: Mp4Box
): Array<{ count: number; delta: number }> {
  const view = new DataView(data, box.offset + box.headerSize);
  const entryCount = view.getUint32(4);
  const entries: Array<{ count: number; delta: number }> = [];

  for (let i = 0; i < entryCount; i++) {
    entries.push({
      count: view.getUint32(8 + i * 8),
      delta: view.getUint32(8 + i * 8 + 4),
    });
  }

  return entries;
}

// ─── Container Box Children ────────────────────────────────────

function parseContainerBox(
  data: ArrayBuffer,
  startOffset: number,
  endOffset?: number
): Mp4Box[] {
  const end = endOffset ?? data.byteLength;
  const view = new DataView(data);
  const children: Mp4Box[] = [];
  let offset = startOffset;

  while (offset < end - 8) {
    let size = view.getUint32(offset);
    const type = readBoxType(view, offset + 4);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      const hi = view.getUint32(offset + 8);
      const lo = view.getUint32(offset + 12);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) break;

    children.push({ type, offset, size, headerSize });
    offset += size;
  }

  return children;
}

// ─── Helpers ───────────────────────────────────────────────────

function readBoxType(view: DataView, offset: number): string {
  return String.fromCharCode(
    view.getUint8(offset),
    view.getUint8(offset + 1),
    view.getUint8(offset + 2),
    view.getUint8(offset + 3)
  );
}

function sampleIndexToTimeMs(
  sampleIndex: number,
  timeEntries: Array<{ count: number; delta: number }>,
  timescale: number
): number {
  // sampleIndex is 1-based
  let remaining = sampleIndex - 1;
  let ticks = 0;

  for (const entry of timeEntries) {
    if (remaining <= 0) break;
    const consumed = Math.min(remaining, entry.count);
    ticks += consumed * entry.delta;
    remaining -= consumed;
  }

  return Math.round((ticks / timescale) * 1000);
}

/**
 * Estimate the byte offset of a sample using chunk offsets and sample sizes.
 * This is a simplified mapping — for full accuracy, stsc (sample-to-chunk) should
 * also be parsed. For keyframe-aligned range fetching, this estimate is sufficient
 * as ranges are typically fetched with generous padding.
 */
function estimateByteOffset(
  sampleIndex: number,
  sampleSizes: number[],
  chunkOffsets: number[]
): number {
  if (chunkOffsets.length === 0 || sampleSizes.length === 0) return 0;

  // Sum sample sizes up to the target index (1-based)
  let byteSum = 0;
  for (let i = 0; i < sampleIndex - 1 && i < sampleSizes.length; i++) {
    byteSum += sampleSizes[i];
  }

  // Use first chunk offset as base
  return chunkOffsets[0] + byteSum;
}

// ─── Public Utilities ──────────────────────────────────────────

/**
 * Find the nearest keyframe at or before a given time position.
 * Returns the keyframe entry, or null if no keyframes are available.
 */
export function findNearestKeyframe(
  timeMs: number,
  keyframes: KeyframeEntry[]
): KeyframeEntry | null {
  if (keyframes.length === 0) return null;

  let best = keyframes[0];
  for (const kf of keyframes) {
    if (kf.timeMs <= timeMs) {
      best = kf;
    } else {
      break;
    }
  }

  return best;
}

/**
 * Compute the byte range needed to serve playback from a given time
 * through a prefetch window, aligned to keyframe boundaries.
 */
export function computeSeekRange(
  timeMs: number,
  prefetchWindowMs: number,
  keyframes: KeyframeEntry[],
  totalSize: number
): ByteRange | null {
  if (keyframes.length === 0) return null;

  const startKf = findNearestKeyframe(timeMs, keyframes);
  if (!startKf) return null;

  const endTime = timeMs + prefetchWindowMs;
  let endKf = keyframes[keyframes.length - 1];
  for (const kf of keyframes) {
    if (kf.timeMs > endTime) {
      endKf = kf;
      break;
    }
  }

  return {
    fromBytes: startKf.byteOffset,
    toBytes: Math.min(endKf.byteOffset + (endKf.byteOffset > 0 ? 1024 * 1024 : 0), totalSize),
  };
}

// ─── Init Segment Helpers (non-faststart → faststart) ──────────

/**
 * Rewrite stco/co64 chunk offsets in a moov atom to account for
 * the moov being repositioned BEFORE mdat in the byte stream.
 *
 * When MSE receives [ftyp][moov][mdat] instead of [ftyp][mdat][moov],
 * every absolute chunk offset must be shifted by +moov.size so the
 * offsets point to the correct positions within the rearranged stream.
 *
 * Returns a new buffer — the original is not modified.
 */
export function rewriteChunkOffsets(
  moovData: ArrayBuffer,
  offsetDelta: number
): ArrayBuffer {
  const copy = moovData.slice(0);
  const view = new DataView(copy);

  let headerSize = 8;
  if (copy.byteLength >= 4 && view.getUint32(0) === 1) headerSize = 16;

  rewriteBoxTree(view, headerSize, copy.byteLength, offsetDelta);
  return copy;
}

const CONTAINER_TYPES = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts"]);

function rewriteBoxTree(
  view: DataView,
  start: number,
  end: number,
  delta: number
): void {
  let offset = start;
  while (offset < end - 8) {
    let size = view.getUint32(offset);
    const type = readBoxType(view, offset + 4);
    let headerSize = 8;

    if (size === 1) {
      if (offset + 16 > end) break;
      const hi = view.getUint32(offset + 8);
      const lo = view.getUint32(offset + 12);
      size = hi * 0x100000000 + lo;
      headerSize = 16;
    } else if (size === 0) {
      size = end - offset;
    }

    if (size < headerSize || offset + size > end) break;

    if (type === "stco") {
      const base = offset + headerSize;
      const count = view.getUint32(base + 4);
      for (let i = 0; i < count; i++) {
        const pos = base + 8 + i * 4;
        view.setUint32(pos, view.getUint32(pos) + delta);
      }
    } else if (type === "co64") {
      const base = offset + headerSize;
      const count = view.getUint32(base + 4);
      for (let i = 0; i < count; i++) {
        const pos = base + 8 + i * 8;
        const hi = view.getUint32(pos);
        const lo = view.getUint32(pos + 4);
        const val = hi * 0x100000000 + lo + delta;
        view.setUint32(pos, Math.floor(val / 0x100000000));
        view.setUint32(pos + 4, val % 0x100000000);
      }
    } else if (CONTAINER_TYPES.has(type)) {
      rewriteBoxTree(view, offset + headerSize, offset + size, delta);
    }

    offset += size;
  }
}
