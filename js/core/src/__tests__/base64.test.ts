import { describe, expect, it } from "vitest";
import { base64ToArrayBuffer, base64ToBytes, bytesToBase64 } from "../base64";

function randomBytes(n: number, seed: number): Uint8Array {
  const out = new Uint8Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) >>> 0;
    out[i] = s >>> 24;
  }
  return out;
}

describe("base64", () => {
  it("matches Node's Buffer for every tail length and across chunk boundaries", () => {
    for (const n of [0, 1, 2, 3, 4, 5, 255, 256, 0x3000 - 1, 0x3000, 0x3000 + 1, 100_003]) {
      const bytes = randomBytes(n, n + 7);
      const expected = Buffer.from(bytes).toString("base64");
      expect(bytesToBase64(bytes)).toBe(expected);
      expect(Buffer.from(base64ToBytes(expected)).equals(Buffer.from(bytes))).toBe(true);
    }
  });

  it("covers every byte value", () => {
    const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
    const b64 = bytesToBase64(bytes);
    expect(b64).toBe(Buffer.from(bytes).toString("base64"));
    expect(Array.from(base64ToBytes(b64))).toEqual(Array.from(bytes));
  });

  it("decodes unpadded, url-safe and line-wrapped input", () => {
    const bytes = randomBytes(1000, 3);
    const std = Buffer.from(bytes).toString("base64");
    const url = std.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    const wrapped = std.replace(/.{76}/g, "$&\r\n");
    for (const input of [std.replace(/=+$/, ""), url, wrapped]) {
      expect(Buffer.from(base64ToBytes(input)).equals(Buffer.from(bytes))).toBe(true);
    }
  });

  it("returns an ArrayBuffer sized to the data", () => {
    const buf = base64ToArrayBuffer("aGVsbG8=");
    expect(buf.byteLength).toBe(5);
    expect(new TextDecoder().decode(buf)).toBe("hello");
  });

  it("rejects characters outside the alphabet", () => {
    expect(() => base64ToBytes("ab$d")).toThrow(/invalid character at 2/);
  });
});
