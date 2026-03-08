import { describe, it, expect } from "vitest";
import { parseHlsManifest } from "../hls/manifest-parser.js";

const BASE_URL = "https://cdn.example.com/stream/";

describe("parseHlsManifest", () => {
  describe("master playlist", () => {
    const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=1280000,RESOLUTION=720x480,CODECS="avc1.64001f,mp4a.40.2"
720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2560000,RESOLUTION=1280x720,CODECS="avc1.640020,mp4a.40.2"
1080p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=480x270
480p.m3u8`;

    it("detects master playlist type", () => {
      const result = parseHlsManifest(master, BASE_URL);
      expect(result.type).toBe("master");
    });

    it("parses all variants", () => {
      const result = parseHlsManifest(master, BASE_URL);
      if (result.type !== "master") throw new Error("Expected master");
      expect(result.variants).toHaveLength(3);
    });

    it("extracts bandwidth", () => {
      const result = parseHlsManifest(master, BASE_URL);
      if (result.type !== "master") throw new Error("Expected master");
      expect(result.variants[0].bandwidth).toBe(1280000);
      expect(result.variants[1].bandwidth).toBe(2560000);
    });

    it("extracts resolution", () => {
      const result = parseHlsManifest(master, BASE_URL);
      if (result.type !== "master") throw new Error("Expected master");
      expect(result.variants[0].resolution).toEqual({ width: 720, height: 480 });
      expect(result.variants[1].resolution).toEqual({ width: 1280, height: 720 });
    });

    it("extracts codecs", () => {
      const result = parseHlsManifest(master, BASE_URL);
      if (result.type !== "master") throw new Error("Expected master");
      expect(result.variants[0].codecs).toBe("avc1.64001f,mp4a.40.2");
    });

    it("resolves relative URIs", () => {
      const result = parseHlsManifest(master, BASE_URL);
      if (result.type !== "master") throw new Error("Expected master");
      expect(result.variants[0].uri).toBe("https://cdn.example.com/stream/720p.m3u8");
    });
  });

  describe("media playlist (VOD)", () => {
    const vod = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-VERSION:3
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:9.009,
segment_000.ts
#EXTINF:9.009,
segment_001.ts
#EXTINF:9.009,
segment_002.ts
#EXTINF:3.003,
segment_003.ts
#EXT-X-ENDLIST`;

    it("detects media playlist type", () => {
      const result = parseHlsManifest(vod, BASE_URL);
      expect(result.type).toBe("media");
    });

    it("detects VOD stream type", () => {
      const result = parseHlsManifest(vod, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.streamType).toBe("vod");
      expect(result.endList).toBe(true);
    });

    it("parses segments with durations", () => {
      const result = parseHlsManifest(vod, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.segments).toHaveLength(4);
      expect(result.segments[0].duration).toBeCloseTo(9.009);
      expect(result.segments[3].duration).toBeCloseTo(3.003);
    });

    it("resolves segment URIs", () => {
      const result = parseHlsManifest(vod, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.segments[0].uri).toBe(
        "https://cdn.example.com/stream/segment_000.ts"
      );
    });

    it("calculates total duration", () => {
      const result = parseHlsManifest(vod, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.totalDuration).toBeCloseTo(30.03);
    });

    it("reads target duration", () => {
      const result = parseHlsManifest(vod, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.targetDuration).toBe(10);
    });
  });

  describe("media playlist (live)", () => {
    const live = `#EXTM3U
#EXT-X-TARGETDURATION:6
#EXT-X-MEDIA-SEQUENCE:2680
#EXTINF:5.5,
segment_2680.ts
#EXTINF:5.5,
segment_2681.ts
#EXTINF:5.5,
segment_2682.ts`;

    it("detects live stream (no ENDLIST)", () => {
      const result = parseHlsManifest(live, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.streamType).toBe("live");
      expect(result.endList).toBe(false);
    });

    it("reads media sequence", () => {
      const result = parseHlsManifest(live, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.mediaSequence).toBe(2680);
    });
  });

  describe("encrypted segments", () => {
    const encrypted = `#EXTM3U
#EXT-X-TARGETDURATION:10
#EXT-X-KEY:METHOD=AES-128,URI="key_001.bin",IV=0x1234567890abcdef
#EXTINF:10,
segment_001.ts
#EXTINF:10,
segment_002.ts
#EXT-X-KEY:METHOD=AES-128,URI="key_002.bin",IV=0xfedcba0987654321
#EXTINF:10,
segment_003.ts
#EXT-X-ENDLIST`;

    it("attaches encryption key to segments", () => {
      const result = parseHlsManifest(encrypted, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      expect(result.segments[0].key).not.toBeNull();
      expect(result.segments[0].key!.method).toBe("AES-128");
      expect(result.segments[0].key!.uri).toContain("key_001.bin");
    });

    it("tracks key rotation across segments", () => {
      const result = parseHlsManifest(encrypted, BASE_URL);
      if (result.type !== "media") throw new Error("Expected media");
      // Segments 1 & 2 have key_001, segment 3 has key_002
      expect(result.segments[0].key!.uri).toContain("key_001");
      expect(result.segments[1].key!.uri).toContain("key_001");
      expect(result.segments[2].key!.uri).toContain("key_002");
    });
  });

  it("throws on invalid manifest", () => {
    expect(() => parseHlsManifest("not a manifest", BASE_URL)).toThrow();
  });
});
