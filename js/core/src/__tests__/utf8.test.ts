import { afterEach, describe, expect, it, vi } from "vitest";
import { utf8Decode, utf8DecodeFallback, utf8Encode, utf8EncodeFallback } from "../utf8.js";

// The fallbacks run on React Native's JavaScriptCore, which has no
// TextEncoder/TextDecoder; Node's are the reference they must match.

const STRINGS = [
  "",
  "plain ascii",
  "café ñ ü",
  "日本語のテキスト",
  "emoji 🎬🎞️ and 👩‍👩‍👧",
  "\u0000\u007f\u0080\u07ff\u0800\uffff",
  "lone high \ud83c at the end \ud83c",
  "high then text \ud83cx",
  "lone low \udc00 here",
  "x".repeat(20000) + "é🎬",
];

const BYTES: number[][] = [
  [0xef, 0xbb, 0xbf, 0x68, 0x69], // BOM, then "hi"
  [0xc0, 0x80], // overlong NUL
  [0xe0, 0x80, 0x80], // overlong
  [0xed, 0xa0, 0x80], // encoded surrogate
  [0xf4, 0x90, 0x80, 0x80], // above U+10FFFF
  [0xe2, 0x82], // truncated
  [0x61, 0x80, 0x62], // stray continuation
  [0xff, 0xfe, 0x61],
  [0xf0, 0x9f, 0x8e, 0xac, 0xf0, 0x9f], // emoji, then a truncated one
];

describe("utf8 fallbacks", () => {
  it.each(STRINGS.map((s) => [s.slice(0, 30), s]))("encode matches TextEncoder: %s", (_, s) => {
    expect(Array.from(utf8EncodeFallback(s))).toEqual(Array.from(new TextEncoder().encode(s)));
  });

  it.each(STRINGS.map((s) => [s.slice(0, 30), s]))("decode matches TextDecoder: %s", (_, s) => {
    const bytes = new TextEncoder().encode(s);
    expect(utf8DecodeFallback(bytes)).toBe(new TextDecoder().decode(bytes));
  });

  it.each(BYTES.map((b) => [b.map((x) => x.toString(16)).join(" "), b]))(
    "decodes invalid or marked input like TextDecoder: %s",
    (_, b) => {
      const bytes = new Uint8Array(b);
      expect(utf8DecodeFallback(bytes)).toBe(new TextDecoder().decode(bytes));
    },
  );
});

describe("utf8Encode / utf8Decode without the globals", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("round-trips through the fallbacks, from a buffer and from a view", () => {
    vi.stubGlobal("TextEncoder", undefined);
    vi.stubGlobal("TextDecoder", undefined);
    const s = '{"key":"日本語 🎬"}';
    const bytes = utf8Encode(s);
    expect(utf8Decode(bytes.buffer as ArrayBuffer)).toBe(s);
    const padded = new Uint8Array(bytes.length + 4);
    padded.set(bytes, 2);
    expect(utf8Decode(padded.subarray(2, 2 + bytes.length))).toBe(s);
    expect(utf8Decode(new DataView(padded.buffer, 2, bytes.length))).toBe(s);
  });
});
