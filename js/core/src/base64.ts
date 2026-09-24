// Pure-JS base64, because React Native's JavaScriptCore on Android has no
// `atob`/`btoa` and no `Buffer`. The byte-at-a-time table loops also avoid the
// intermediate binary string those globals need.

const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const ENCODE = Array.from(ALPHABET);
const DECODE = new Uint8Array(256).fill(255);
for (let i = 0; i < ALPHABET.length; i++) DECODE[ALPHABET.charCodeAt(i)] = i;
DECODE[45] = 62; // '-' (url-safe)
DECODE[95] = 63; // '_' (url-safe)

/** Encode bytes as padded standard base64. */
export function bytesToBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  const CHUNK = 0x3000;
  for (let start = 0; start < bytes.length; start += CHUNK) {
    const end = Math.min(start + CHUNK, bytes.length);
    let s = "";
    let i = start;
    for (; i + 2 < end; i += 3) {
      const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
      s += ENCODE[n >> 18] + ENCODE[(n >> 12) & 63] + ENCODE[(n >> 6) & 63] + ENCODE[n & 63];
    }
    if (i < end) {
      const b1 = i + 1 < end ? bytes[i + 1] : 0;
      const n = (bytes[i] << 16) | (b1 << 8);
      s += ENCODE[n >> 18] + ENCODE[(n >> 12) & 63];
      s += i + 1 < end ? ENCODE[(n >> 6) & 63] + "=" : "==";
    }
    parts.push(s);
  }
  return parts.join("");
}

/**
 * Decode standard or url-safe base64, padded or not. Whitespace is skipped;
 * any other character outside the alphabet throws.
 */
export function base64ToBytes(b64: string): Uint8Array {
  const out = new Uint8Array(Math.floor((b64.length * 3) / 4));
  let o = 0;
  let acc = 0;
  let bits = 0;
  for (let i = 0; i < b64.length; i++) {
    const c = b64.charCodeAt(i);
    if (c === 61) break; // '=' padding ends the data
    if (c === 32 || c === 10 || c === 13 || c === 9) continue;
    const v = c < 256 ? DECODE[c] : 255;
    if (v === 255) throw new Error(`base64: invalid character at ${i}`);
    acc = ((acc << 6) | v) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.slice(0, o);
}

/** `base64ToBytes` as a standalone `ArrayBuffer`. */
export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  return base64ToBytes(b64).buffer as ArrayBuffer;
}
