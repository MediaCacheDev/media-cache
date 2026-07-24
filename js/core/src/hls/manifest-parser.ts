/**
 * HLS manifest parser.
 *
 * Parses .m3u8 playlists (both master and media) into structured data
 * for segment-level caching. Handles:
 * - Master playlist (variant streams with bandwidth/resolution)
 * - Media playlist (segment list with durations)
 * - AES-128 encryption keys
 * - VOD, live, and event stream types
 * - Byte-range segments (EXT-X-BYTERANGE)
 */

// ─── Types ─────────────────────────────────────────────────────

export type HlsStreamType = "vod" | "live" | "event";

export interface HlsVariant {
  uri: string;
  bandwidth: number;
  resolution: { width: number; height: number } | null;
  codecs: string | null;
  name: string | null;
}

export interface HlsSegment {
  uri: string;
  duration: number;
  index: number;
  byteRange: { offset: number; length: number } | null;
  key: HlsEncryptionKey | null;
  discontinuity: boolean;
}

export interface HlsEncryptionKey {
  method: "AES-128" | "SAMPLE-AES" | "NONE";
  uri: string | null;
  iv: string | null;
}

export interface HlsMasterPlaylist {
  type: "master";
  variants: HlsVariant[];
  raw: string;
}

/**
 * Initialization segment declared by `EXT-X-MAP` (fMP4 / CMAF). Players need it
 * before any media segment, so a ranged/variant warm always includes it.
 */
export interface HlsInitSegment {
  uri: string;
  byteRange: { offset: number; length: number } | null;
}

export interface HlsMediaPlaylist {
  type: "media";
  streamType: HlsStreamType;
  targetDuration: number;
  mediaSequence: number;
  segments: HlsSegment[];
  /** `EXT-X-MAP` init segment (fMP4), or `null` for TS playlists. */
  initSegment: HlsInitSegment | null;
  totalDuration: number;
  endList: boolean;
  raw: string;
}

export type HlsPlaylist = HlsMasterPlaylist | HlsMediaPlaylist;

// ─── Parser ────────────────────────────────────────────────────

/**
 * Parse an HLS manifest string. Automatically detects master vs. media playlist.
 */
export function parseHlsManifest(content: string, baseUrl: string): HlsPlaylist {
  const lines = content.split(/\r?\n/).map((l) => l.trim());

  if (!lines.some((l) => l.startsWith("#EXTM3U"))) {
    throw new Error("[MediaCache/HLS] Invalid manifest: missing #EXTM3U header");
  }

  const isMaster = lines.some((l) => l.startsWith("#EXT-X-STREAM-INF:"));

  if (isMaster) {
    return parseMasterPlaylist(lines, baseUrl, content);
  }
  return parseMediaPlaylist(lines, baseUrl, content);
}

function parseMasterPlaylist(
  lines: string[],
  baseUrl: string,
  raw: string
): HlsMasterPlaylist {
  const variants: HlsVariant[] = [];

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-STREAM-INF:".length));
      const uri = findNextUri(lines, i + 1);
      if (!uri) continue;

      const resolution = attrs.RESOLUTION
        ? parseResolution(attrs.RESOLUTION)
        : null;

      variants.push({
        uri: resolveUrl(uri, baseUrl),
        bandwidth: parseInt(attrs.BANDWIDTH ?? "0", 10),
        resolution,
        codecs: attrs.CODECS ?? null,
        name: attrs.NAME ?? null,
      });
    }
  }

  return { type: "master", variants, raw };
}

function parseMediaPlaylist(
  lines: string[],
  baseUrl: string,
  raw: string
): HlsMediaPlaylist {
  const segments: HlsSegment[] = [];
  let targetDuration = 0;
  let mediaSequence = 0;
  let endList = false;
  let currentKey: HlsEncryptionKey | null = null;
  let segmentIndex = 0;
  let nextDuration = 0;
  let nextByteRange: { offset: number; length: number } | null = null;
  let nextDiscontinuity = false;
  let streamType: HlsStreamType = "vod";
  let byteRangeOffset = 0;
  let initSegment: HlsInitSegment | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    if (line.startsWith("#EXT-X-MAP:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MAP:".length));
      let byteRange: { offset: number; length: number } | null = null;
      if (attrs.BYTERANGE) {
        const [lengthStr, offsetStr] = stripQuotes(attrs.BYTERANGE).split("@");
        const length = parseInt(lengthStr, 10);
        const offset = offsetStr !== undefined ? parseInt(offsetStr, 10) : 0;
        byteRange = { offset, length };
      }
      initSegment = {
        uri: attrs.URI ? resolveUrl(stripQuotes(attrs.URI), baseUrl) : "",
        byteRange,
      };
    } else if (line.startsWith("#EXT-X-TARGETDURATION:")) {
      targetDuration = parseFloat(line.slice("#EXT-X-TARGETDURATION:".length));
    } else if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      mediaSequence = parseInt(line.slice("#EXT-X-MEDIA-SEQUENCE:".length), 10);
    } else if (line === "#EXT-X-ENDLIST") {
      endList = true;
    } else if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      const type = line.slice("#EXT-X-PLAYLIST-TYPE:".length).trim();
      if (type === "EVENT") streamType = "event";
      else if (type === "VOD") streamType = "vod";
    } else if (line.startsWith("#EXT-X-KEY:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-KEY:".length));
      currentKey = {
        method: (attrs.METHOD ?? "NONE") as HlsEncryptionKey["method"],
        uri: attrs.URI ? resolveUrl(stripQuotes(attrs.URI), baseUrl) : null,
        iv: attrs.IV ?? null,
      };
    } else if (line.startsWith("#EXTINF:")) {
      nextDuration = parseFloat(line.slice("#EXTINF:".length).split(",")[0]);
    } else if (line.startsWith("#EXT-X-BYTERANGE:")) {
      const val = line.slice("#EXT-X-BYTERANGE:".length);
      const [lengthStr, offsetStr] = val.split("@");
      const length = parseInt(lengthStr, 10);
      const offset = offsetStr !== undefined
        ? parseInt(offsetStr, 10)
        : byteRangeOffset;
      nextByteRange = { offset, length };
      byteRangeOffset = offset + length;
    } else if (line.startsWith("#EXT-X-DISCONTINUITY")) {
      nextDiscontinuity = true;
    } else if (line && !line.startsWith("#")) {
      // Segment URI
      segments.push({
        uri: resolveUrl(line, baseUrl),
        duration: nextDuration,
        index: segmentIndex++,
        byteRange: nextByteRange,
        key: currentKey,
        discontinuity: nextDiscontinuity,
      });
      nextDuration = 0;
      nextByteRange = null;
      nextDiscontinuity = false;
    }
  }

  if (!endList && segments.length > 0) {
    streamType = "live";
  }

  const totalDuration = segments.reduce((sum, s) => sum + s.duration, 0);

  return {
    type: "media",
    streamType,
    targetDuration,
    mediaSequence,
    segments,
    initSegment,
    totalDuration,
    endList,
    raw,
  };
}

// ─── Helpers ───────────────────────────────────────────────────

function parseAttributes(str: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const regex = /([A-Z0-9-]+)=("([^"]*)"|([^,]*))/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(str)) !== null) {
    attrs[match[1]] = match[3] ?? match[4];
  }

  return attrs;
}

function parseResolution(str: string): { width: number; height: number } | null {
  const [w, h] = str.split("x");
  if (!w || !h) return null;
  return { width: parseInt(w, 10), height: parseInt(h, 10) };
}

function findNextUri(lines: string[], startIndex: number): string | null {
  for (let i = startIndex; i < lines.length; i++) {
    const line = lines[i];
    if (line && !line.startsWith("#")) return line;
  }
  return null;
}

function resolveUrl(uri: string, baseUrl: string): string {
  if (uri.startsWith("http://") || uri.startsWith("https://")) return uri;

  try {
    return new URL(uri, baseUrl).href;
  } catch {
    // Fallback: simple path joining
    const base = baseUrl.replace(/[^/]*$/, "");
    return base + uri;
  }
}

function stripQuotes(str: string): string {
  if (str.startsWith('"') && str.endsWith('"')) {
    return str.slice(1, -1);
  }
  return str;
}
