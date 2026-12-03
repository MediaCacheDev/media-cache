// ─────────────────────────────────────────────────────────────────────────────
// GENERATED FILE - do not edit.
//
//   source:     js/core/src/utf8.ts
//   regenerate: make gen-rn-shared
//
// UTF-8 with a fallback for JavaScriptCore, which lacks TextEncoder and
// TextDecoder - no engine, wanted by both packages. The core owns the original.
// ─────────────────────────────────────────────────────────────────────────────

// UTF-8 for every engine the core runs on. React Native's JavaScriptCore (the
// old architecture's default, and the opt-in engine on the new one) has no
// TextEncoder or TextDecoder, so the core calls these instead. Where the
// globals exist they do the work; the fallbacks follow the WHATWG Encoding
// spec, so both give the same result: a lone surrogate encodes as U+FFFD,
// invalid bytes decode as U+FFFD, and a leading byte-order mark is dropped.

let encoder: TextEncoder | undefined;
let decoder: TextDecoder | undefined;

/** Encode a string as UTF-8. */
export function utf8Encode(s: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") return (encoder ??= new TextEncoder()).encode(s);
  return utf8EncodeFallback(s);
}

/** Decode UTF-8 bytes to a string. */
export function utf8Decode(data: ArrayBuffer | ArrayBufferView): string {
  if (typeof TextDecoder !== "undefined") return (decoder ??= new TextDecoder()).decode(data);
  const bytes =
    data instanceof Uint8Array
      ? data
      : ArrayBuffer.isView(data)
        ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
        : new Uint8Array(data);
  return utf8DecodeFallback(bytes);
}

/** @internal Exported for tests, which compare it with TextEncoder. */
export function utf8EncodeFallback(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdfff) {
      const lo = c <= 0xdbff && i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        c = 0x10000 + ((c - 0xd800) << 10) + (lo - 0xdc00);
        i++;
      } else {
        c = 0xfffd;
      }
    }
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c < 0x10000) {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    } else {
      out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return new Uint8Array(out);
}

/** @internal Exported for tests, which compare it with TextDecoder. */
export function utf8DecodeFallback(bytes: Uint8Array): string {
  const parts: string[] = [];
  let units: number[] = [];
  const emit = (cp: number) => {
    if (cp > 0xffff) {
      cp -= 0x10000;
      units.push(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
    } else {
      units.push(cp);
    }
    if (units.length >= 0x2000) {
      parts.push(String.fromCharCode(...units));
      units = [];
    }
  };

  let cp = 0;
  let needed = 0;
  let seen = 0;
  let lower = 0x80;
  let upper = 0xbf;
  let i = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  for (; i < bytes.length; i++) {
    const b = bytes[i];
    if (needed === 0) {
      if (b <= 0x7f) {
        emit(b);
      } else if (b >= 0xc2 && b <= 0xdf) {
        needed = 1;
        cp = b & 0x1f;
      } else if (b >= 0xe0 && b <= 0xef) {
        if (b === 0xe0) lower = 0xa0;
        if (b === 0xed) upper = 0x9f;
        needed = 2;
        cp = b & 0xf;
      } else if (b >= 0xf0 && b <= 0xf4) {
        if (b === 0xf0) lower = 0x90;
        if (b === 0xf4) upper = 0x8f;
        needed = 3;
        cp = b & 0x7;
      } else {
        emit(0xfffd);
      }
      continue;
    }
    if (b < lower || b > upper) {
      // The sequence ends early: replace what was read, then reread this byte.
      cp = needed = seen = 0;
      lower = 0x80;
      upper = 0xbf;
      emit(0xfffd);
      i--;
      continue;
    }
    lower = 0x80;
    upper = 0xbf;
    cp = (cp << 6) | (b & 0x3f);
    if (++seen === needed) {
      emit(cp);
      cp = needed = seen = 0;
    }
  }
  if (needed !== 0) emit(0xfffd);
  if (units.length) parts.push(String.fromCharCode(...units));
  return parts.join("");
}
