import { describe, it, expect } from "vitest";
import { parseDashMpd } from "../dash/mpd-parser.js";

const BASE_URL = "https://cdn.example.com/dash/";

describe("parseDashMpd", () => {
  const simpleMpd = `<?xml version="1.0"?>
<MPD xmlns="urn:mpeg:dash:schema:mpd:2011"
     type="static"
     mediaPresentationDuration="PT1M30S"
     minBufferTime="PT2S">
  <Period id="1" duration="PT1M30S">
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="720p" bandwidth="1500000" width="1280" height="720">
        <SegmentTemplate media="segment_$Number$.m4s"
                         initialization="init.mp4"
                         startNumber="1"
                         timescale="1000"
                         duration="4000"/>
      </Representation>
      <Representation id="480p" bandwidth="800000" width="854" height="480">
        <SegmentTemplate media="segment_$Number$.m4s"
                         initialization="init.mp4"
                         startNumber="1"
                         timescale="1000"
                         duration="4000"/>
      </Representation>
    </AdaptationSet>
    <AdaptationSet mimeType="audio/mp4" contentType="audio">
      <Representation id="audio_en" bandwidth="128000">
        <SegmentTemplate media="audio_$Number$.m4s"
                         initialization="audio_init.mp4"
                         startNumber="1"
                         timescale="1000"
                         duration="4000"/>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

  it("parses MPD type", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    expect(mpd.type).toBe("static");
  });

  it("parses media presentation duration", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    expect(mpd.mediaPresentationDuration).toBe(90); // 1m30s
  });

  it("parses min buffer time", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    expect(mpd.minBufferTime).toBe(2);
  });

  it("parses periods", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    expect(mpd.periods).toHaveLength(1);
    expect(mpd.periods[0].id).toBe("1");
  });

  it("parses adaptation sets", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    const period = mpd.periods[0];
    expect(period.adaptationSets).toHaveLength(2);
    expect(period.adaptationSets[0].mimeType).toBe("video/mp4");
    expect(period.adaptationSets[1].mimeType).toBe("audio/mp4");
  });

  it("parses representations", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    const videoAs = mpd.periods[0].adaptationSets[0];
    expect(videoAs.representations).toHaveLength(2);
    expect(videoAs.representations[0].id).toBe("720p");
    expect(videoAs.representations[0].bandwidth).toBe(1500000);
    expect(videoAs.representations[0].width).toBe(1280);
    expect(videoAs.representations[0].height).toBe(720);
  });

  it("resolves segment URLs from template", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    const rep = mpd.periods[0].adaptationSets[0].representations[0];
    expect(rep.segments.length).toBeGreaterThan(0);
    expect(rep.segments[0].uri).toBe(
      "https://cdn.example.com/dash/segment_1.m4s"
    );
    expect(rep.segments[1].uri).toBe(
      "https://cdn.example.com/dash/segment_2.m4s"
    );
  });

  it("computes segment durations", () => {
    const mpd = parseDashMpd(simpleMpd, BASE_URL);
    const rep = mpd.periods[0].adaptationSets[0].representations[0];
    expect(rep.segments[0].duration).toBe(4); // 4000/1000
    expect(rep.segments[0].startTime).toBe(0);
    expect(rep.segments[1].startTime).toBe(4);
  });

  describe("SegmentTimeline", () => {
    const timelineMpd = `<?xml version="1.0"?>
<MPD type="dynamic" minBufferTime="PT2S">
  <Period>
    <AdaptationSet mimeType="video/mp4" contentType="video">
      <Representation id="v1" bandwidth="2000000">
        <SegmentTemplate media="chunk_$Time$.m4s"
                         initialization="init.mp4"
                         timescale="90000">
          <SegmentTimeline>
            <S t="0" d="180000" r="2"/>
            <S d="90000"/>
          </SegmentTimeline>
        </SegmentTemplate>
      </Representation>
    </AdaptationSet>
  </Period>
</MPD>`;

    it("parses timeline-based segments", () => {
      const mpd = parseDashMpd(timelineMpd, BASE_URL);
      const rep = mpd.periods[0].adaptationSets[0].representations[0];

      // r="2" means 3 repetitions (0, 1, 2), then 1 more segment
      expect(rep.segments).toHaveLength(4);
      expect(rep.segments[0].uri).toContain("chunk_0.m4s");
      expect(rep.segments[1].uri).toContain("chunk_180000.m4s");
      expect(rep.segments[2].uri).toContain("chunk_360000.m4s");
      expect(rep.segments[3].uri).toContain("chunk_540000.m4s");
    });

    it("computes durations from timeline", () => {
      const mpd = parseDashMpd(timelineMpd, BASE_URL);
      const rep = mpd.periods[0].adaptationSets[0].representations[0];

      // 180000/90000 = 2 seconds each for first 3
      expect(rep.segments[0].duration).toBe(2);
      expect(rep.segments[1].duration).toBe(2);
      // 90000/90000 = 1 second for last
      expect(rep.segments[3].duration).toBe(1);
    });

    it("detects dynamic MPD type", () => {
      const mpd = parseDashMpd(timelineMpd, BASE_URL);
      expect(mpd.type).toBe("dynamic");
    });
  });
});
