import { describe, expect, it } from "vitest";

import {
  INTRO_ANCHOR,
  SESSIONS,
  formatMinutes,
  isPublished,
  playerSrc,
  sessionAnchor,
} from "../making-of";

describe("Making of MediaCache: series data", () => {
  it("numbers sessions 1, 2, 3… with no gaps or repeats", () => {
    expect(SESSIONS.map((s) => s.number)).toEqual(SESSIONS.map((_, i) => i + 1));
  });

  it("gives every session an anchor distinct from the others and from the introduction's", () => {
    const anchors = [INTRO_ANCHOR, ...SESSIONS.map((s) => sessionAnchor(s.number))];
    expect(new Set(anchors).size).toBe(anchors.length);
  });

  it("treats a video as published once it has a source", () => {
    expect(isPublished({})).toBe(false);
    expect(isPublished({ minutes: 4 })).toBe(false);
    expect(isPublished({ source: { kind: "youtube", id: "abc" } })).toBe(true);
  });
});

describe("formatMinutes", () => {
  it("keeps short videos in minutes", () => {
    expect(formatMinutes(2)).toBe("2 min");
    expect(formatMinutes(59)).toBe("59 min");
  });

  it("never shows a published video as 0 min", () => {
    expect(formatMinutes(0.3)).toBe("1 min");
  });

  it("switches to hours from an hour up, padding the minutes", () => {
    expect(formatMinutes(60)).toBe("1 h");
    expect(formatMinutes(210)).toBe("3 h 30 min");
    expect(formatMinutes(305)).toBe("5 h 05 min");
  });
});

describe("playerSrc", () => {
  it("embeds YouTube through the no-cookie host", () => {
    expect(playerSrc({ kind: "youtube", id: "dQw4w9WgXcQ" })).toBe(
      "https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ",
    );
  });

  it("escapes an id rather than letting it change the path", () => {
    expect(playerSrc({ kind: "youtube", id: "a/b?c" })).toBe(
      "https://www.youtube-nocookie.com/embed/a%2Fb%3Fc",
    );
  });

  it("plays a file from its own URL", () => {
    expect(playerSrc({ kind: "file", src: "/video/session-1.mp4" })).toBe("/video/session-1.mp4");
  });
});
