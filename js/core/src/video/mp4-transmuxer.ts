/**
 * Transmuxes non-fragmented MP4 → fragmented MP4 (fMP4) on the fly.
 *
 * Chrome's MSE requires fMP4:
 *   Init segment:  ftyp + moov (with mvex/trex, empty sample tables)
 *   Media segment: moof (mfhd + traf per track) + mdat
 *
 * This module builds both from the parsed sample tables of a
 * non-fragmented MP4 file. ExoPlayer's Boxes.java and
 * FragmentedMp4Writer.java were used as reference for the exact
 * binary layouts.
 */

import type { Mp4TrackInfo, StscEntry, CttsEntry } from "./mp4-parser.js";

// ─── Public Types ──────────────────────────────────────────────

export interface SampleInfo {
  /** 0-based index within the track */
  index: number;
  /** Absolute byte offset in the original file */
  offset: number;
  /** Sample size in bytes */
  size: number;
  /** Duration in track-timescale units */
  duration: number;
  /** True for keyframes (sync samples) */
  isKeyframe: boolean;
  /** Composition time offset in timescale units (for B-frames) */
  cttsOffset: number;
}

export interface TrackFragment {
  trackId: number;
  timescale: number;
  baseDecodeTime: number;
  hasBFrames: boolean;
  samples: SampleInfo[];
  /** Raw sample data buffers, one per sample, in order */
  sampleData: ArrayBuffer[];
}

export interface FragmentPlan {
  /** Video sample range [startIdx, endIdx) for this fragment */
  videoStart: number;
  videoEnd: number;
  /** Audio sample range [startIdx, endIdx) for this fragment */
  audioStart: number;
  audioEnd: number;
}

// ─── Sample Table Construction ─────────────────────────────────

/**
 * Build a complete per-sample table (offset, size, duration, flags)
 * from the parsed track info. Requires stsc + stco + stsz + stts.
 */
export function buildSampleTable(track: Mp4TrackInfo): SampleInfo[] {
  const { sampleSizes, chunkOffsets, stscEntries, timeEntries, cttsEntries } = track;
  const sampleCount = sampleSizes.length;
  if (sampleCount === 0) return [];

  const syncSet = new Set(track.keyframes.map((k) => k.sampleIndex)); // 1-indexed

  // Expand stsc → per-chunk sample counts
  const chunkCount = chunkOffsets.length;
  const samplesInChunk: number[] = new Array(chunkCount);
  for (let ci = 0; ci < chunkCount; ci++) {
    const chunk1 = ci + 1; // stsc uses 1-indexed chunks
    let spc = 1; // default
    for (let si = stscEntries.length - 1; si >= 0; si--) {
      if (stscEntries[si].firstChunk <= chunk1) {
        spc = stscEntries[si].samplesPerChunk;
        break;
      }
    }
    samplesInChunk[ci] = spc;
  }

  // Expand stts → per-sample durations
  const durations: number[] = new Array(sampleCount);
  let dIdx = 0;
  for (const entry of timeEntries) {
    for (let j = 0; j < entry.count && dIdx < sampleCount; j++) {
      durations[dIdx++] = entry.delta;
    }
  }
  while (dIdx < sampleCount) durations[dIdx++] = 0;

  // Expand ctts → per-sample composition offsets
  const cttsOffsets: number[] = new Array(sampleCount).fill(0);
  if (cttsEntries.length > 0) {
    let cIdx = 0;
    for (const entry of cttsEntries) {
      for (let j = 0; j < entry.count && cIdx < sampleCount; j++) {
        cttsOffsets[cIdx++] = entry.offset;
      }
    }
  }

  // Build per-sample info using chunk offsets + per-chunk sample counts
  const samples: SampleInfo[] = new Array(sampleCount);
  let sampleIdx = 0;
  for (let ci = 0; ci < chunkCount; ci++) {
    let offsetInChunk = 0;
    const spc = samplesInChunk[ci];
    for (let s = 0; s < spc && sampleIdx < sampleCount; s++) {
      samples[sampleIdx] = {
        index: sampleIdx,
        offset: chunkOffsets[ci] + offsetInChunk,
        size: sampleSizes[sampleIdx],
        duration: durations[sampleIdx],
        isKeyframe: syncSet.size === 0 || syncSet.has(sampleIdx + 1), // stss is 1-indexed; if no stss, all are sync
        cttsOffset: cttsOffsets[sampleIdx],
      };
      offsetInChunk += sampleSizes[sampleIdx];
      sampleIdx++;
    }
  }

  return samples;
}

/**
 * Plan keyframe-aligned fragments for progressive download.
 * Each fragment starts at a video keyframe and runs to the next one.
 * Audio samples covering the same time range are included.
 */
export function planFragments(
  videoSamples: SampleInfo[],
  audioSamples: SampleInfo[],
  videoTimescale: number,
  audioTimescale: number,
): FragmentPlan[] {
  if (videoSamples.length === 0) return [];

  // Find keyframe boundaries
  const kfIndices: number[] = [];
  for (let i = 0; i < videoSamples.length; i++) {
    if (videoSamples[i].isKeyframe) kfIndices.push(i);
  }
  if (kfIndices.length === 0) kfIndices.push(0);

  const plans: FragmentPlan[] = [];
  let audioIdx = 0;

  for (let k = 0; k < kfIndices.length; k++) {
    const videoStart = kfIndices[k];
    const videoEnd = k + 1 < kfIndices.length ? kfIndices[k + 1] : videoSamples.length;

    // Compute video time range in seconds
    let videoTimeEnd = 0;
    for (let i = 0; i < videoEnd; i++) {
      videoTimeEnd += videoSamples[i].duration;
    }
    const videoEndSec = videoTimeEnd / videoTimescale;

    // Include audio samples up to the same time
    const audioStart = audioIdx;
    let audioTime = 0;
    for (let i = 0; i < audioIdx; i++) audioTime += audioSamples[i].duration;
    while (audioIdx < audioSamples.length) {
      const nextTime = (audioTime + audioSamples[audioIdx].duration) / audioTimescale;
      if (nextTime > videoEndSec + 0.01) break; // small tolerance
      audioTime += audioSamples[audioIdx].duration;
      audioIdx++;
    }

    plans.push({ videoStart, videoEnd, audioStart, audioEnd: audioIdx });
  }

  return plans;
}

// ─── fMP4 Init Segment ────────────────────────────────────────

/**
 * Build an fMP4 init segment from a non-fragmented MP4's `ftyp` and `moov`.
 *
 * The MSE ISO BMFF byte-stream format requires:
 *   - one `trex` box inside `mvex` for **every** `trak` in `moov`
 *     (ISO/IEC 14496-12 §8.8.3 - "exactly one TrackExtendsBox shall be
 *     present in MovieExtendsBox for each track in the MovieBox").
 *   - sample-table boxes (`stts`, `stsc`, `stsz`, `stco`/`co64`, `stss`,
 *     `ctts`) inside each `stbl` with `entry_count = 0`, since all sample
 *     metadata now arrives in `moof` boxes instead.
 *
 * The `mvex` is inserted **immediately after `mvhd`** (before any `trak`).
 * Spec ordering is unconstrained but most parsers - Chrome's included -
 * are happiest when `mvex` arrives first.
 *
 * The `trackIds` argument is no longer needed: every `trak` in the moov
 * is enumerated and gets its own `trex`. (Earlier versions emitted a
 * `trex` only for tracks we planned to feed, which produced an invalid
 * init segment for files with metadata / disabled tracks added by
 * encoders like ffmpeg.)
 */
export function buildFmp4Init(
  ftypData: ArrayBuffer,
  moovData: ArrayBuffer,
): ArrayBuffer {
  const trakIds = collectTrakIds(moovData);
  if (trakIds.length === 0) {
    throw new Error("buildFmp4Init: moov contains no trak boxes");
  }

  const trexParts: Uint8Array[] = trakIds.map((id) => buildTrex(id));
  const mvex = wrapBox("mvex", concat(trexParts));

  const newMoov = insertMvexAfterMvhd(new Uint8Array(moovData), mvex);

  zeroSampleTables(newMoov, newMoov.byteLength);

  patchBoxSize(newMoov, 0);

  const result = new Uint8Array(ftypData.byteLength + newMoov.byteLength);
  result.set(new Uint8Array(ftypData));
  result.set(newMoov, ftypData.byteLength);
  return result.buffer;
}

/**
 * Insert `mvex` immediately after the `mvhd` child of `moov`. Returns a
 * fresh buffer holding the rewritten moov; the caller is responsible for
 * patching the moov size header afterwards.
 */
const TWO_POW_32 = 4294967296;

/**
 * A box's 64-bit extended size, exact below 2^53 - past any box that fits in
 * memory. Not BigInt: React Native's JavaScriptCore on Android has none, and a
 * BigInt literal fails the parse of the whole bundle there, not just this path.
 */
function readLargeSize(view: DataView, offset: number): number {
  return view.getUint32(offset) * TWO_POW_32 + view.getUint32(offset + 4);
}

function insertMvexAfterMvhd(moov: Uint8Array, mvex: Uint8Array): Uint8Array {
  const view = new DataView(moov.buffer, moov.byteOffset, moov.byteLength);
  const moovHeader = view.getUint32(0) === 1 ? 16 : 8;

  // Find mvhd (or insert at start of moov children if not present)
  let insertAt = moovHeader;
  let pos = moovHeader;
  while (pos + 8 <= moov.byteLength) {
    let boxSize = view.getUint32(pos);
    if (boxSize === 1) boxSize = readLargeSize(view, pos + 8);
    if (boxSize === 0 || boxSize < 8) break;
    const type = String.fromCharCode(
      view.getUint8(pos + 4), view.getUint8(pos + 5),
      view.getUint8(pos + 6), view.getUint8(pos + 7),
    );
    if (type === "mvhd") {
      insertAt = pos + boxSize;
      break;
    }
    pos += boxSize;
  }

  const out = new Uint8Array(moov.byteLength + mvex.byteLength);
  out.set(moov.subarray(0, insertAt), 0);
  out.set(mvex, insertAt);
  out.set(moov.subarray(insertAt), insertAt + mvex.byteLength);
  return out;
}

/** Patch the 32-bit size field of the box starting at `offset`. */
function patchBoxSize(data: Uint8Array, offset: number): void {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const size = data.byteLength - offset;
  if (view.getUint32(offset) === 1) {
    view.setUint32(offset + 8, Math.floor(size / TWO_POW_32));
    view.setUint32(offset + 12, size >>> 0);
  } else {
    view.setUint32(offset, size);
  }
}

/** Walk moov's children and collect every trak's track_id from its tkhd. */
function collectTrakIds(moovData: ArrayBuffer): number[] {
  const view = new DataView(moovData);
  const moovHeader = view.getUint32(0) === 1 ? 16 : 8;
  const ids: number[] = [];
  let pos = moovHeader;
  while (pos + 8 <= moovData.byteLength) {
    let boxSize = view.getUint32(pos);
    let header = 8;
    if (boxSize === 1) {
      boxSize = readLargeSize(view, pos + 8);
      header = 16;
    }
    if (boxSize === 0 || boxSize < header) break;
    const type = String.fromCharCode(
      view.getUint8(pos + 4), view.getUint8(pos + 5),
      view.getUint8(pos + 6), view.getUint8(pos + 7),
    );
    if (type === "trak") {
      const id = readTkhdTrackId(view, pos + header, pos + boxSize);
      if (id != null) ids.push(id);
    }
    pos += boxSize;
  }
  return ids;
}

function readTkhdTrackId(view: DataView, start: number, end: number): number | null {
  let pos = start;
  while (pos + 8 <= end) {
    const boxSize = view.getUint32(pos);
    const type = String.fromCharCode(
      view.getUint8(pos + 4), view.getUint8(pos + 5),
      view.getUint8(pos + 6), view.getUint8(pos + 7),
    );
    if (boxSize === 0 || boxSize < 8) return null;
    if (type === "tkhd") {
      const version = view.getUint8(pos + 8);
      // tkhd v0: version(1) + flags(3) + ctime(4) + mtime(4) + track_id(4) ...
      // tkhd v1: version(1) + flags(3) + ctime(8) + mtime(8) + track_id(4) ...
      const idOffset = version === 1 ? pos + 8 + 4 + 8 + 8 : pos + 8 + 4 + 4 + 4;
      if (idOffset + 4 <= pos + boxSize) return view.getUint32(idOffset);
      return null;
    }
    pos += boxSize;
  }
  return null;
}

/**
 * Walk the moov box tree (within `data[0..limit)`) and zero out
 * the entry_count field of stts, stsc, stsz, stco, co64, stss, ctts.
 * These boxes all share the layout: version(1) + flags(3) + entry_count(4).
 * For stsz: version(1) + flags(3) + sample_size(4) + sample_count(4).
 */
function zeroSampleTables(data: Uint8Array, limit: number): void {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const stblTypes = new Set(["stts", "stsc", "stco", "co64", "stss", "ctts"]);

  function walk(start: number, end: number): void {
    let pos = start;
    while (pos + 8 <= end) {
      let boxSize = view.getUint32(pos);
      const type = String.fromCharCode(
        view.getUint8(pos + 4), view.getUint8(pos + 5),
        view.getUint8(pos + 6), view.getUint8(pos + 7),
      );

      if (boxSize === 0) break;
      let headerSize = 8;
      if (boxSize === 1 && pos + 16 <= end) {
        // 64-bit extended size
        boxSize = readLargeSize(view, pos + 8);
        headerSize = 16;
      }
      if (boxSize < headerSize) break;
      const boxEnd = Math.min(pos + boxSize, end);

      if (stblTypes.has(type)) {
        // version(1) + flags(3) + entry_count(4): zero the count at headerSize+4
        const countOff = pos + headerSize + 4;
        if (countOff + 4 <= boxEnd) {
          view.setUint32(countOff, 0);
        }
      } else if (type === "stsz") {
        // version(1) + flags(3) + sample_size(4) + sample_count(4)
        const countOff = pos + headerSize + 8;
        if (countOff + 4 <= boxEnd) {
          view.setUint32(countOff, 0);
        }
      }

      // Recurse into container boxes
      const containers = new Set([
        "moov", "trak", "mdia", "minf", "stbl", "edts", "dinf", "udta",
      ]);
      if (containers.has(type)) {
        walk(pos + headerSize, boxEnd);
      }

      pos = boxEnd;
    }
  }

  // Skip moov header to start scanning children
  let moovHeaderSize = 8;
  if (limit >= 4 && view.getUint32(0) === 1) moovHeaderSize = 16;
  walk(moovHeaderSize, limit);
}

// ─── fMP4 Media Segment ───────────────────────────────────────

/**
 * Build one fMP4 media segment (moof + mdat) from track fragments.
 *
 * Layout follows ExoPlayer's FragmentedMp4Writer:
 *   moof { mfhd, traf { tfhd, tfdt, trun } … }
 *   mdat { [track1 samples][track2 samples]… }
 *
 * trun.data_offset is relative to the moof start (using the
 * default-base-is-moof flag in tfhd).
 */
export function buildFmp4Segment(
  sequenceNumber: number,
  trackFragments: TrackFragment[],
): ArrayBuffer {
  // Pre-calculate moof size so we can set data_offset in trun
  const moofSize = calcMoofSize(trackFragments);
  const mdatHeaderSize = 8;

  // Build traf boxes
  const trafParts: Uint8Array[] = [];
  let dataOffset = moofSize + mdatHeaderSize;

  for (const tf of trackFragments) {
    const totalTrackData = tf.sampleData.reduce((s, d) => s + d.byteLength, 0);
    const tfhd = buildTfhd(tf.trackId);
    const tfdt = buildTfdt(tf.baseDecodeTime);
    const trun = buildTrun(tf.samples, dataOffset, tf.hasBFrames);
    trafParts.push(wrapBox("traf", concat([tfhd, tfdt, trun])));
    dataOffset += totalTrackData;
  }

  const mfhd = buildMfhd(sequenceNumber);
  const moof = wrapBox("moof", concat([mfhd, ...trafParts]));

  // Build mdat
  const totalSampleBytes = trackFragments.reduce(
    (s, tf) => s + tf.sampleData.reduce((ss, d) => ss + d.byteLength, 0),
    0,
  );
  const mdatSize = mdatHeaderSize + totalSampleBytes;
  const mdatHeader = new Uint8Array(mdatHeaderSize);
  const mdatView = new DataView(mdatHeader.buffer);
  mdatView.setUint32(0, mdatSize);
  mdatHeader.set([0x6d, 0x64, 0x61, 0x74], 4); // "mdat"

  // Assemble moof + mdat_header + samples
  const result = new Uint8Array(moof.byteLength + mdatSize);
  result.set(moof);
  result.set(mdatHeader, moof.byteLength);
  let pos = moof.byteLength + mdatHeaderSize;
  for (const tf of trackFragments) {
    for (const buf of tf.sampleData) {
      result.set(new Uint8Array(buf), pos);
      pos += buf.byteLength;
    }
  }

  return result.buffer;
}

// ─── Box Builders ──────────────────────────────────────────────

function buildTrex(trackId: number): Uint8Array {
  const buf = new ArrayBuffer(24);
  const v = new DataView(buf);
  v.setUint32(0, 0);          // version + flags
  v.setUint32(4, trackId);
  v.setUint32(8, 1);          // default_sample_description_index
  v.setUint32(12, 0);         // default_sample_duration
  v.setUint32(16, 0);         // default_sample_size
  v.setUint32(20, 0);         // default_sample_flags
  return wrapBox("trex", new Uint8Array(buf));
}

function buildMfhd(sequenceNumber: number): Uint8Array {
  const buf = new ArrayBuffer(8);
  const v = new DataView(buf);
  v.setUint32(0, 0);                // version + flags
  v.setUint32(4, sequenceNumber);
  return wrapBox("mfhd", new Uint8Array(buf));
}

function buildTfhd(trackId: number): Uint8Array {
  // flags: 0x020000 = default-base-is-moof (offsets relative to moof start)
  const buf = new ArrayBuffer(8);
  const v = new DataView(buf);
  v.setUint32(0, 0x00020000);       // version=0, flags=default-base-is-moof
  v.setUint32(4, trackId);
  return wrapBox("tfhd", new Uint8Array(buf));
}

function buildTfdt(baseDecodeTime: number): Uint8Array {
  // version 1 for 64-bit baseMediaDecodeTime
  const buf = new ArrayBuffer(12);
  const v = new DataView(buf);
  v.setUint32(0, 0x01000000);       // version=1, flags=0
  // 64-bit baseMediaDecodeTime (safe for files < 2^53 timescale ticks)
  v.setUint32(4, Math.floor(baseDecodeTime / 0x100000000));
  v.setUint32(8, baseDecodeTime >>> 0);
  return wrapBox("tfdt", new Uint8Array(buf));
}

function buildTrun(
  samples: SampleInfo[],
  dataOffset: number,
  hasBFrames: boolean,
): Uint8Array {
  // flags: data-offset(0x1) | duration(0x100) | size(0x200) | flags(0x400) | [ctts(0x800)]
  let flags = 0x000001 | 0x000100 | 0x000200 | 0x000400;
  if (hasBFrames) flags |= 0x000800;
  const version = hasBFrames ? 1 : 0;

  const perSample = hasBFrames ? 16 : 12;
  const contentSize = 12 + samples.length * perSample;
  const buf = new ArrayBuffer(contentSize);
  const v = new DataView(buf);

  v.setUint32(0, (version << 24) | flags);
  v.setUint32(4, samples.length);
  v.setInt32(8, dataOffset);

  let off = 12;
  for (const s of samples) {
    v.setUint32(off, s.duration);       off += 4;
    v.setUint32(off, s.size);           off += 4;
    // sync=0x02000000, non-sync=0x01010000 (ExoPlayer convention)
    v.setUint32(off, s.isKeyframe ? 0x02000000 : 0x01010000); off += 4;
    if (hasBFrames) {
      v.setInt32(off, s.cttsOffset);    off += 4;
    }
  }

  return wrapBox("trun", new Uint8Array(buf));
}

// ─── Sizing helper ─────────────────────────────────────────────

function calcMoofSize(tracks: TrackFragment[]): number {
  const moofHeader = 8;
  const mfhdBox = 8 + 8; // header + content
  let trafTotal = 0;
  for (const tf of tracks) {
    const trafHeader = 8;
    const tfhdBox = 8 + 8;  // header + content (default-base-is-moof: 8 bytes content)
    const tfdtBox = 8 + 12; // header + content (v1: 12 bytes)
    const perSample = tf.hasBFrames ? 16 : 12;
    const trunBox = 8 + 12 + tf.samples.length * perSample;
    trafTotal += trafHeader + tfhdBox + tfdtBox + trunBox;
  }
  return moofHeader + mfhdBox + trafTotal;
}

// ─── Utility ───────────────────────────────────────────────────

function wrapBox(type: string, content: Uint8Array): Uint8Array {
  const size = 8 + content.byteLength;
  const box = new Uint8Array(size);
  const view = new DataView(box.buffer);
  view.setUint32(0, size);
  box[4] = type.charCodeAt(0);
  box[5] = type.charCodeAt(1);
  box[6] = type.charCodeAt(2);
  box[7] = type.charCodeAt(3);
  box.set(content, 8);
  return box;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const totalLen = parts.reduce((s, p) => s + p.byteLength, 0);
  const out = new Uint8Array(totalLen);
  let pos = 0;
  for (const p of parts) {
    out.set(p, pos);
    pos += p.byteLength;
  }
  return out;
}
