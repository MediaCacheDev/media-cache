/**
 * Minimal DASH MPD parser.
 *
 * Parses a subset of the MPD XML format sufficient for segment-level caching:
 * - Period elements
 * - AdaptationSet / Representation hierarchy
 * - SegmentTemplate with $Number$ and $Time$ substitution
 * - SegmentList with explicit segment URLs
 * - BaseURL resolution
 *
 * Uses a simple regex+split XML parser — no DOM dependency, works everywhere.
 */

// ─── Types ─────────────────────────────────────────────────────

export interface DashMpd {
  type: "static" | "dynamic";
  mediaPresentationDuration: number | null;
  minBufferTime: number | null;
  periods: DashPeriod[];
  raw: string;
}

export interface DashPeriod {
  id: string | null;
  start: number | null;
  duration: number | null;
  adaptationSets: DashAdaptationSet[];
}

export interface DashAdaptationSet {
  id: string | null;
  mimeType: string | null;
  codecs: string | null;
  width: number | null;
  height: number | null;
  contentType: string | null;
  representations: DashRepresentation[];
  segmentTemplate: DashSegmentTemplate | null;
}

export interface DashRepresentation {
  id: string;
  bandwidth: number;
  width: number | null;
  height: number | null;
  codecs: string | null;
  segmentTemplate: DashSegmentTemplate | null;
  baseUrl: string | null;
  segments: DashSegment[];
}

export interface DashSegmentTemplate {
  media: string;
  initialization: string | null;
  startNumber: number;
  timescale: number;
  duration: number | null;
  timeline: Array<{ t?: number; d: number; r?: number }>;
}

export interface DashSegment {
  uri: string;
  index: number;
  startTime: number;
  duration: number;
}

// ─── Parser ────────────────────────────────────────────────────

/**
 * Parse a DASH MPD XML string into structured data.
 */
export function parseDashMpd(content: string, baseUrl: string): DashMpd {
  const type = extractAttr(content, "MPD", "type") === "dynamic" ? "dynamic" : "static";
  const mediaPresentationDuration = parseDuration(
    extractAttr(content, "MPD", "mediaPresentationDuration")
  );
  const minBufferTime = parseDuration(
    extractAttr(content, "MPD", "minBufferTime")
  );

  const periods = extractElements(content, "Period").map((periodXml, idx) =>
    parsePeriod(periodXml, baseUrl, idx)
  );

  return {
    type,
    mediaPresentationDuration,
    minBufferTime,
    periods,
    raw: content,
  };
}

function parsePeriod(xml: string, baseUrl: string, index: number): DashPeriod {
  const id = extractAttrFromTag(xml, "Period", "id");
  const start = parseDuration(extractAttrFromTag(xml, "Period", "start"));
  const duration = parseDuration(extractAttrFromTag(xml, "Period", "duration"));

  const periodBaseUrl = extractInnerText(xml, "BaseURL");
  const resolvedBase = periodBaseUrl
    ? resolveUrl(periodBaseUrl, baseUrl)
    : baseUrl;

  const adaptationSets = extractElements(xml, "AdaptationSet").map((asXml) =>
    parseAdaptationSet(asXml, resolvedBase)
  );

  return { id, start, duration, adaptationSets };
}

function parseAdaptationSet(xml: string, baseUrl: string): DashAdaptationSet {
  const id = extractAttrFromTag(xml, "AdaptationSet", "id");
  const mimeType = extractAttrFromTag(xml, "AdaptationSet", "mimeType");
  const codecs = extractAttrFromTag(xml, "AdaptationSet", "codecs");
  const width = parseIntOrNull(extractAttrFromTag(xml, "AdaptationSet", "width"));
  const height = parseIntOrNull(extractAttrFromTag(xml, "AdaptationSet", "height"));
  const contentType = extractAttrFromTag(xml, "AdaptationSet", "contentType");

  const segmentTemplate = extractSegmentTemplate(xml);

  const representations = extractElements(xml, "Representation").map((repXml) =>
    parseRepresentation(repXml, baseUrl, segmentTemplate)
  );

  return { id, mimeType, codecs, width, height, contentType, representations, segmentTemplate };
}

function parseRepresentation(
  xml: string,
  baseUrl: string,
  parentTemplate: DashSegmentTemplate | null
): DashRepresentation {
  const id = extractAttrFromTag(xml, "Representation", "id") ?? "0";
  const bandwidth = parseInt(
    extractAttrFromTag(xml, "Representation", "bandwidth") ?? "0",
    10
  );
  const width = parseIntOrNull(extractAttrFromTag(xml, "Representation", "width"));
  const height = parseIntOrNull(extractAttrFromTag(xml, "Representation", "height"));
  const codecs = extractAttrFromTag(xml, "Representation", "codecs");

  const repBaseUrl = extractInnerText(xml, "BaseURL");
  const resolvedBase = repBaseUrl ? resolveUrl(repBaseUrl, baseUrl) : baseUrl;

  const segmentTemplate = extractSegmentTemplate(xml) ?? parentTemplate;

  const segments = segmentTemplate
    ? resolveSegments(segmentTemplate, resolvedBase, id, bandwidth)
    : [];

  return {
    id,
    bandwidth,
    width,
    height,
    codecs,
    segmentTemplate,
    baseUrl: resolvedBase,
    segments,
  };
}

function extractSegmentTemplate(xml: string): DashSegmentTemplate | null {
  const tagMatch = xml.match(/<SegmentTemplate\s([^>]*)\/?>/);
  if (!tagMatch) return null;

  const attrs = tagMatch[1];
  const media = extractAttrVal(attrs, "media") ?? "";
  const initialization = extractAttrVal(attrs, "initialization");
  const startNumber = parseInt(extractAttrVal(attrs, "startNumber") ?? "1", 10);
  const timescale = parseInt(extractAttrVal(attrs, "timescale") ?? "1", 10);
  const duration = parseIntOrNull(extractAttrVal(attrs, "duration"));

  // Parse SegmentTimeline if present
  const timeline: Array<{ t?: number; d: number; r?: number }> = [];
  const timelineMatch = xml.match(/<SegmentTimeline>([\s\S]*?)<\/SegmentTimeline>/);
  if (timelineMatch) {
    const sElements = timelineMatch[1].match(/<S\s[^/]*\/>/g) ?? [];
    for (const s of sElements) {
      const t = parseIntOrNull(extractAttrVal(s, "t")) ?? undefined;
      const d = parseInt(extractAttrVal(s, "d") ?? "0", 10);
      const r = parseIntOrNull(extractAttrVal(s, "r")) ?? undefined;
      timeline.push({ t, d, r });
    }
  }

  return { media, initialization, startNumber, timescale, duration, timeline };
}

/**
 * Resolve a SegmentTemplate into concrete segment URLs.
 */
function resolveSegments(
  template: DashSegmentTemplate,
  baseUrl: string,
  representationId: string,
  bandwidth: number
): DashSegment[] {
  const segments: DashSegment[] = [];

  if (template.timeline.length > 0) {
    // SegmentTimeline-based
    let time = 0;
    let number = template.startNumber;

    for (const entry of template.timeline) {
      if (entry.t !== undefined) time = entry.t;
      const repeat = (entry.r ?? 0) + 1;

      for (let i = 0; i < repeat; i++) {
        const uri = substituteTemplate(
          template.media, representationId, bandwidth, number, time
        );
        segments.push({
          uri: resolveUrl(uri, baseUrl),
          index: number - template.startNumber,
          startTime: time / template.timescale,
          duration: entry.d / template.timescale,
        });
        time += entry.d;
        number++;
      }
    }
  } else if (template.duration) {
    // Duration-based (fixed segment duration)
    const segDuration = template.duration / template.timescale;
    // Generate a reasonable number of segments (up to 1000)
    for (let i = 0; i < 1000; i++) {
      const number = template.startNumber + i;
      const time = i * template.duration;
      const uri = substituteTemplate(
        template.media, representationId, bandwidth, number, time
      );
      segments.push({
        uri: resolveUrl(uri, baseUrl),
        index: i,
        startTime: time / template.timescale,
        duration: segDuration,
      });
    }
  }

  return segments;
}

function substituteTemplate(
  template: string,
  id: string,
  bandwidth: number,
  number: number,
  time: number
): string {
  return template
    .replace(/\$RepresentationID\$/g, id)
    .replace(/\$Bandwidth\$/g, String(bandwidth))
    .replace(/\$Number\$/g, String(number))
    .replace(/\$Number%(\d+)d\$/g, (_m, width) => String(number).padStart(parseInt(width, 10), "0"))
    .replace(/\$Time\$/g, String(time));
}

// ─── XML Helpers (regex-based, no DOM needed) ──────────────────

function extractElements(xml: string, tagName: string): string[] {
  const results: string[] = [];
  const regex = new RegExp(`<${tagName}[\\s>][\\s\\S]*?<\\/${tagName}>`, "g");
  let match: RegExpExecArray | null;
  while ((match = regex.exec(xml)) !== null) {
    results.push(match[0]);
  }
  return results;
}

function extractAttr(xml: string, tagName: string, attrName: string): string | null {
  const tagMatch = xml.match(new RegExp(`<${tagName}\\s([^>]*)>`));
  if (!tagMatch) return null;
  return extractAttrVal(tagMatch[1], attrName);
}

function extractAttrFromTag(xml: string, tagName: string, attrName: string): string | null {
  const tagMatch = xml.match(new RegExp(`<${tagName}\\s([^>]*)\\/?>`));
  if (!tagMatch) return null;
  return extractAttrVal(tagMatch[1], attrName);
}

function extractAttrVal(attrs: string, name: string): string | null {
  const match = attrs.match(new RegExp(`(?:^|\\s)${name}="([^"]*)"`, "i"));
  return match ? match[1] : null;
}

function extractInnerText(xml: string, tagName: string): string | null {
  const match = xml.match(new RegExp(`<${tagName}>([^<]*)</${tagName}>`));
  return match ? match[1].trim() : null;
}

function resolveUrl(uri: string, baseUrl: string): string {
  if (uri.startsWith("http://") || uri.startsWith("https://")) return uri;
  try {
    return new URL(uri, baseUrl).href;
  } catch {
    const base = baseUrl.replace(/[^/]*$/, "");
    return base + uri;
  }
}

/**
 * Parse ISO 8601 duration: PT1H2M3.4S → seconds
 */
function parseDuration(str: string | null): number | null {
  if (!str) return null;
  const match = str.match(/PT(?:(\d+)H)?(?:(\d+)M)?(?:([\d.]+)S)?/);
  if (!match) return null;
  const hours = parseFloat(match[1] ?? "0");
  const minutes = parseFloat(match[2] ?? "0");
  const seconds = parseFloat(match[3] ?? "0");
  return hours * 3600 + minutes * 60 + seconds;
}

function parseIntOrNull(str: string | null | undefined): number | null {
  if (!str) return null;
  const n = parseInt(str, 10);
  return isNaN(n) ? null : n;
}
