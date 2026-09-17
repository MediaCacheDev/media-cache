/**
 * Manifest-aware warm planning - pure helpers shared by the `get()`/`prefetch()`
 * composite path. Detection + variant selection + segment windowing have **no**
 * I/O; the orchestrator in `media-cache.ts` does the fetching and member writes.
 *
 * The cache never plays the manifest (hls.js / dash.js / AVPlayer / ExoPlayer
 * own ABR + playback). This module only decides *which members to materialise*
 * for an offline / head-start warm: pick a variant (default highest-bitrate),
 * window its segments by a time range, and always include the init/map.
 */

import type { TimeRange, VariantInfo } from "../types.js";
import type {
  HlsMasterPlaylist,
  HlsMediaPlaylist,
} from "../hls/manifest-parser.js";
import type { DashMpd, DashRepresentation } from "../dash/mpd-parser.js";

/** Which adaptive format a URL/payload is. */
export type ManifestKind = "hls" | "dash";

/** A member the orchestrator should fetch and write into the parent entry. */
export interface MemberPlan {
  /** Member id (segment URL; byte-range form `url#start-end`). */
  id: string;
  /** Absolute URL to fetch. */
  url: string;
  /** What the member is - drives per-class TTL + metrics. */
  kind: "manifest" | "playlist" | "init" | "segment" | "key";
  /** Sub-range for `EXT-X-BYTERANGE` / DASH SegmentBase single-file segments. */
  byteRange?: { offset: number; length: number };
}

/**
 * Detect an HLS/DASH manifest by content-type (preferred) then file extension.
 * Returns `null` for progressive / non-manifest assets.
 */
export function detectManifestKind(
  url: string,
  contentType?: string | null,
): ManifestKind | null {
  const ct = (contentType ?? "").toLowerCase();
  if (ct.includes("mpegurl")) return "hls"; // application/(vnd.apple.)mpegurl, audio/mpegurl
  if (ct.includes("dash+xml")) return "dash";
  const path = url.split(/[?#]/, 1)[0].toLowerCase();
  if (path.endsWith(".m3u8")) return "hls";
  if (path.endsWith(".mpd")) return "dash";
  return null;
}

// ─── Variant selection ──────────────────────────────────────────────────────

/** HLS master variant → neutral {@link VariantInfo}. */
export function hlsVariantInfos(master: HlsMasterPlaylist): VariantInfo[] {
  return master.variants.map((v) => ({
    bandwidth: v.bandwidth,
    width: v.resolution?.width ?? null,
    height: v.resolution?.height ?? null,
    codecs: v.codecs,
    uri: v.uri,
  }));
}

/** DASH representation → neutral {@link VariantInfo}. */
export function dashVariantInfo(rep: DashRepresentation): VariantInfo {
  return {
    bandwidth: rep.bandwidth,
    width: rep.width,
    height: rep.height,
    codecs: rep.codecs,
    uri: rep.baseUrl ?? rep.id,
  };
}

/**
 * Parsed form of the public `bitrate` string. The single knob that drives both
 * warm/prefetch rendition selection and player ABR capping.
 *
 * - `highest` - best rendition (the default; unset ≡ `"highest"` ≡ `"auto"`).
 * - `lowest` - smallest rendition.
 * - `cap` - highest rendition at or below `bps` bits/sec (else the lowest).
 */
export type BitratePreference =
  | { kind: "highest" }
  | { kind: "lowest" }
  | { kind: "cap"; bps: number };

const BITRATE_RE = /^(\d+(?:\.\d+)?)\s*([kmg])?$/;

/**
 * Parse the public `bitrate` option into a {@link BitratePreference}.
 *
 * Accepts: unset / `""` / `"highest"` / `"auto"` (→ highest), `"lowest"`, plain
 * digits (bits/sec), or a numeric string with a `k`/`M`/`G` suffix (×1e3 / ×1e6 /
 * ×1e9). Unparseable input is lenient - it resolves to `highest` and warns in
 * dev - so it never throws in a playback path.
 */
export function parseBitrate(bitrate?: string | null): BitratePreference {
  if (bitrate == null) return { kind: "highest" };
  const s = bitrate.trim().toLowerCase();
  if (s === "" || s === "highest" || s === "auto") return { kind: "highest" };
  if (s === "lowest") return { kind: "lowest" };
  const m = BITRATE_RE.exec(s);
  if (m) {
    let n = parseFloat(m[1]);
    const suffix = m[2];
    if (suffix === "k") n *= 1_000;
    else if (suffix === "m") n *= 1_000_000;
    else if (suffix === "g") n *= 1_000_000_000;
    if (Number.isFinite(n) && n > 0) return { kind: "cap", bps: Math.floor(n) };
  }
  if (typeof console !== "undefined") {
    console.warn(
      `[media-cache] Unparseable bitrate "${bitrate}" - treating as "highest".`,
    );
  }
  return { kind: "highest" };
}

/**
 * Index of the variant a {@link BitratePreference} picks. Default
 * (`{ kind: "highest" }`) picks the highest bitrate (quality-first, the
 * documented default when `range` is given without `bitrate`). A `cap` picks the
 * highest rendition at or below the cap, else the lowest (never stalls). `-1` for
 * an empty list.
 */
export function selectVariantIndex(
  variants: VariantInfo[],
  pref: BitratePreference = { kind: "highest" },
): number {
  if (variants.length === 0) return -1;
  const indexed = variants.map((v, i) => ({ v, i }));
  const highest = () =>
    indexed.reduce((a, b) => (b.v.bandwidth > a.v.bandwidth ? b : a)).i;
  const lowest = () =>
    indexed.reduce((a, b) => (b.v.bandwidth < a.v.bandwidth ? b : a)).i;

  if (pref.kind === "lowest") return lowest();
  if (pref.kind === "cap") {
    const atOrBelow = indexed.filter((x) => x.v.bandwidth <= pref.bps);
    if (atOrBelow.length === 0) return lowest();
    return atOrBelow.reduce((a, b) => (b.v.bandwidth > a.v.bandwidth ? b : a)).i;
  }
  return highest();
}

// ─── Segment windowing ──────────────────────────────────────────────────────

/**
 * Segments overlapping `[fromSeconds, toSeconds)`; boundaries snap outward to whole
 * segments. With no range, every segment is returned. `startTime` is used when
 * present (DASH); otherwise it's accumulated from `duration` (HLS).
 */
export function selectSegmentWindow<
  T extends { duration: number; startTime?: number },
>(segments: T[], range?: TimeRange): T[] {
  if (!range) return segments.slice();
  const { fromSeconds, toSeconds } = range;
  const out: T[] = [];
  let cursor = 0;
  for (const s of segments) {
    const start = s.startTime ?? cursor;
    const end = start + s.duration;
    if (start < toSeconds && end > fromSeconds) out.push(s);
    cursor = end;
  }
  return out;
}

// ─── HLS member plan ────────────────────────────────────────────────────────

function memberId(
  uri: string,
  byteRange?: { offset: number; length: number } | null,
): string {
  return byteRange
    ? `${uri}#${byteRange.offset}-${byteRange.offset + byteRange.length}`
    : uri;
}

/**
 * Members to warm for an HLS **media** playlist: init/map first (players need it
 * before any segment), then the windowed segments, with each distinct AES key
 * emitted once before the segment that needs it.
 */
export function planHlsMediaMembers(
  playlist: HlsMediaPlaylist,
  range?: TimeRange,
): MemberPlan[] {
  const out: MemberPlan[] = [];
  if (playlist.initSegment?.uri) {
    out.push({
      id: memberId(playlist.initSegment.uri, playlist.initSegment.byteRange),
      url: playlist.initSegment.uri,
      kind: "init",
      ...(playlist.initSegment.byteRange
        ? { byteRange: playlist.initSegment.byteRange }
        : {}),
    });
  }
  const seenKeys = new Set<string>();
  for (const s of selectSegmentWindow(playlist.segments, range)) {
    if (s.key && s.key.method !== "NONE" && s.key.uri && !seenKeys.has(s.key.uri)) {
      seenKeys.add(s.key.uri);
      out.push({ id: s.key.uri, url: s.key.uri, kind: "key" });
    }
    out.push({
      id: memberId(s.uri, s.byteRange),
      url: s.uri,
      kind: "segment",
      ...(s.byteRange ? { byteRange: s.byteRange } : {}),
    });
  }
  return out;
}

// ─── DASH member plan ───────────────────────────────────────────────────────

function resolveUrl(uri: string, baseUrl: string): string {
  if (!uri) return uri;
  if (uri.startsWith("http://") || uri.startsWith("https://")) return uri;
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    return baseUrl.replace(/[^/]*$/, "") + uri;
  }
}

/** Resolved init-segment URL for a representation, or `null` when none. */
export function dashInitUrl(rep: DashRepresentation): string | null {
  const tmpl = rep.segmentTemplate?.initialization;
  if (!tmpl) return null;
  const sub = tmpl
    .replace(/\$RepresentationID\$/g, rep.id)
    .replace(/\$Bandwidth\$/g, String(rep.bandwidth));
  return resolveUrl(sub, rep.baseUrl ?? "");
}

/** Every video representation across all periods/adaptation sets. */
export function collectDashVideoReps(mpd: DashMpd): DashRepresentation[] {
  const video: DashRepresentation[] = [];
  const all: DashRepresentation[] = [];
  for (const period of mpd.periods) {
    for (const as of period.adaptationSets) {
      const isVideo =
        as.contentType === "video" ||
        (as.mimeType?.startsWith("video") ?? false) ||
        as.representations.some((r) => r.height != null);
      for (const rep of as.representations) {
        all.push(rep);
        if (isVideo) video.push(rep);
      }
    }
  }
  return video.length > 0 ? video : all;
}

/** Members to warm for a chosen DASH representation: init then windowed segments. */
export function planDashMembers(
  rep: DashRepresentation,
  range?: TimeRange,
): MemberPlan[] {
  const out: MemberPlan[] = [];
  const init = dashInitUrl(rep);
  if (init) out.push({ id: init, url: init, kind: "init" });
  for (const s of selectSegmentWindow(rep.segments, range)) {
    out.push({ id: s.uri, url: s.uri, kind: "segment" });
  }
  return out;
}
