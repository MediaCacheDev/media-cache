import { describe, it, expect } from "vitest";
import {
  detectManifestKind,
  hlsVariantInfos,
  dashVariantInfo,
  parseBitrate,
  selectVariantIndex,
  selectSegmentWindow,
  planHlsMediaMembers,
  planDashMembers,
  collectDashVideoReps,
  dashInitUrl,
} from "../video/manifest-plan.js";
import { parseHlsManifest } from "../hls/manifest-parser.js";
import { parseDashMpd } from "../dash/mpd-parser.js";
import type { VariantInfo } from "../types.js";

describe("detectManifestKind", () => {
  it("detects by extension", () => {
    expect(detectManifestKind("https://x/v.m3u8")).toBe("hls");
    expect(detectManifestKind("https://x/v.mpd")).toBe("dash");
    expect(detectManifestKind("https://x/v.mp4")).toBeNull();
  });

  it("ignores query/hash when matching extension", () => {
    expect(detectManifestKind("https://x/v.m3u8?token=abc#frag")).toBe("hls");
    expect(detectManifestKind("https://x/v.mpd?t=1")).toBe("dash");
  });

  it("detects by content-type when extension is absent", () => {
    expect(detectManifestKind("https://x/play", "application/vnd.apple.mpegurl")).toBe("hls");
    expect(detectManifestKind("https://x/play", "application/dash+xml")).toBe("dash");
    expect(detectManifestKind("https://x/play", "video/mp4")).toBeNull();
  });
});

describe("parseBitrate", () => {
  it("treats unset/empty/highest/auto as highest", () => {
    expect(parseBitrate(undefined)).toEqual({ kind: "highest" });
    expect(parseBitrate(null)).toEqual({ kind: "highest" });
    expect(parseBitrate("")).toEqual({ kind: "highest" });
    expect(parseBitrate("highest")).toEqual({ kind: "highest" });
    expect(parseBitrate("auto")).toEqual({ kind: "highest" });
    expect(parseBitrate("  HIGHEST ")).toEqual({ kind: "highest" });
  });

  it("parses lowest", () => {
    expect(parseBitrate("lowest")).toEqual({ kind: "lowest" });
    expect(parseBitrate("LOWEST")).toEqual({ kind: "lowest" });
  });

  it("parses plain bits/sec digits", () => {
    expect(parseBitrate("2500000")).toEqual({ kind: "cap", bps: 2_500_000 });
  });

  it("parses k / M / G suffix sugar (case-insensitive)", () => {
    expect(parseBitrate("2500k")).toEqual({ kind: "cap", bps: 2_500_000 });
    expect(parseBitrate("2.5M")).toEqual({ kind: "cap", bps: 2_500_000 });
    expect(parseBitrate("2.5m")).toEqual({ kind: "cap", bps: 2_500_000 });
    expect(parseBitrate("1G")).toEqual({ kind: "cap", bps: 1_000_000_000 });
    expect(parseBitrate(" 800 k ")).toEqual({ kind: "cap", bps: 800_000 });
  });

  it("is lenient - unparseable resolves to highest", () => {
    expect(parseBitrate("fast")).toEqual({ kind: "highest" });
    expect(parseBitrate("-500")).toEqual({ kind: "highest" });
    expect(parseBitrate("0")).toEqual({ kind: "highest" });
  });
});

describe("selectVariantIndex", () => {
  const variants: VariantInfo[] = [
    { bandwidth: 500_000, width: 640, height: 360, codecs: null },
    { bandwidth: 2_000_000, width: 1280, height: 720, codecs: null },
    { bandwidth: 1_000_000, width: 854, height: 480, codecs: null },
  ];

  it("defaults to highest bitrate", () => {
    expect(selectVariantIndex(variants)).toBe(1);
    expect(selectVariantIndex(variants, { kind: "highest" })).toBe(1);
    expect(selectVariantIndex(variants, parseBitrate("auto"))).toBe(1);
  });

  it("selects lowest", () => {
    expect(selectVariantIndex(variants, { kind: "lowest" })).toBe(0);
  });

  it("selects nearest at-or-below a target bitrate", () => {
    expect(selectVariantIndex(variants, { kind: "cap", bps: 1_200_000 })).toBe(2); // 1.0 Mbps
    expect(selectVariantIndex(variants, { kind: "cap", bps: 400_000 })).toBe(0); // below all → lowest
  });

  it("resolves via a parsed bitrate string end-to-end", () => {
    expect(selectVariantIndex(variants, parseBitrate("lowest"))).toBe(0);
    expect(selectVariantIndex(variants, parseBitrate("1200k"))).toBe(2);
  });

  it("returns -1 for an empty list", () => {
    expect(selectVariantIndex([])).toBe(-1);
  });
});

describe("selectSegmentWindow", () => {
  const segs = [
    { duration: 4, startTime: 0 },
    { duration: 4, startTime: 4 },
    { duration: 4, startTime: 8 },
    { duration: 4, startTime: 12 },
  ];

  it("returns all segments with no range", () => {
    expect(selectSegmentWindow(segs)).toHaveLength(4);
  });

  it("includes only overlapping segments, snapping outward", () => {
    // [5,9) overlaps seg[1] (4-8) and seg[2] (8-12)
    const win = selectSegmentWindow(segs, { fromSeconds: 5, toSeconds: 9 });
    expect(win.map((s) => s.startTime)).toEqual([4, 8]);
  });

  it("accumulates startTime when absent (HLS-style)", () => {
    const hls = [{ duration: 4 }, { duration: 4 }, { duration: 4 }];
    const win = selectSegmentWindow(hls, { fromSeconds: 4, toSeconds: 5 });
    expect(win).toHaveLength(1); // the second segment (4-8)
  });
});

describe("planHlsMediaMembers", () => {
  const playlist = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key.bin"
#EXTINF:4,
seg0.m4s
#EXTINF:4,
seg1.m4s
#EXTINF:4,
seg2.m4s
#EXT-X-ENDLIST`;

  it("includes init first, then key + windowed segments", () => {
    const parsed = parseHlsManifest(playlist, "https://x/media.m3u8");
    if (parsed.type !== "media") throw new Error("expected media");
    const plan = planHlsMediaMembers(parsed, { fromSeconds: 0, toSeconds: 4 });
    expect(plan[0].kind).toBe("init");
    expect(plan.some((p) => p.kind === "key")).toBe(true);
    const segs = plan.filter((p) => p.kind === "segment");
    expect(segs).toHaveLength(1); // only seg0 overlaps [0,4)
    expect(segs[0].url).toBe("https://x/seg0.m4s");
  });

  it("emits each distinct key once", () => {
    const parsed = parseHlsManifest(playlist, "https://x/media.m3u8");
    if (parsed.type !== "media") throw new Error("expected media");
    const plan = planHlsMediaMembers(parsed);
    expect(plan.filter((p) => p.kind === "key")).toHaveLength(1);
    expect(plan.filter((p) => p.kind === "segment")).toHaveLength(3);
  });
});

describe("DASH planning", () => {
  const mpd = `<?xml version="1.0"?>
<MPD type="static" mediaPresentationDuration="PT12S">
  <Period>
    <AdaptationSet contentType="video" mimeType="video/mp4">
      <Representation id="v0" bandwidth="500000" width="640" height="360">
        <SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.m4s" startNumber="1" timescale="1" duration="4"/>
      </Representation>
      <Representation id="v1" bandwidth="2000000" width="1280" height="720">
        <SegmentTemplate media="$RepresentationID$-$Number$.m4s" initialization="$RepresentationID$-init.m4s" startNumber="1" timescale="1" duration="4"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  it("collects video representations and picks highest by default", () => {
    const parsed = parseDashMpd(mpd, "https://x/manifest.mpd");
    const reps = collectDashVideoReps(parsed);
    expect(reps).toHaveLength(2);
    const idx = selectVariantIndex(reps.map(dashVariantInfo), undefined);
    expect(reps[idx].id).toBe("v1");
  });

  it("plans init + segments for a representation", () => {
    const parsed = parseDashMpd(mpd, "https://x/manifest.mpd");
    const rep = collectDashVideoReps(parsed)[0];
    expect(dashInitUrl(rep)).toBe("https://x/v0-init.m4s");
    const plan = planDashMembers(rep);
    expect(plan[0].kind).toBe("init");
    expect(plan.filter((p) => p.kind === "segment").length).toBeGreaterThan(0);
  });

  it("hlsVariantInfos maps master variants", () => {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=500000,RESOLUTION=640x360
low.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2000000,RESOLUTION=1280x720
high.m3u8`;
    const parsed = parseHlsManifest(master, "https://x/master.m3u8");
    if (parsed.type !== "master") throw new Error("expected master");
    const infos = hlsVariantInfos(parsed);
    expect(infos.map((i) => i.bandwidth)).toEqual([500_000, 2_000_000]);
    expect(selectVariantIndex(infos)).toBe(1);
  });
});
