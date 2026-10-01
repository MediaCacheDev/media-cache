/**
 * Base64 in both directions without relying on `btoa`/`atob` alone (absent
 * under Node test harnesses) or `Buffer` alone (absent in the browser). Bytes
 * cross the Capacitor bridge as base64 because its JSON codec cannot carry a
 * typed array.
 */

type NodeBuffer = {
  from(b: Uint8Array): { toString(enc: string): string };
  from(s: string, enc: string): Uint8Array;
};

function nodeBuffer(): NodeBuffer | undefined {
  return (globalThis as { Buffer?: NodeBuffer }).Buffer;
}

export function bytesToBase64(bytes: Uint8Array): string {
  const buffer = nodeBuffer();
  if (buffer) return buffer.from(bytes).toString('base64');
  let binary = '';
  // Chunked: `String.fromCharCode(...largeArray)` overflows the stack at
  // roughly 125 KB.
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk) as unknown as number[]);
  }
  return (globalThis as { btoa(s: string): string }).btoa(binary);
}

export function base64ToBytes(b64: string): Uint8Array {
  if (!b64) return new Uint8Array(0);
  const buffer = nodeBuffer();
  if (buffer) return new Uint8Array(buffer.from(b64, 'base64'));
  const binary = (globalThis as { atob(s: string): string }).atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  return toArrayBuffer(base64ToBytes(b64));
}

export function toBase64(data: ArrayBuffer | Uint8Array): string {
  return bytesToBase64(data instanceof Uint8Array ? data : new Uint8Array(data));
}

/** An `ArrayBuffer` holding exactly `data`'s bytes (a view's buffer may be larger). */
export function toArrayBuffer(data: ArrayBuffer | Uint8Array): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data;
  return data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
}

/**
 * Strip the `file://` scheme. `Filesystem.getUri()` returns
 * `file:///absolute/path`, but the native side wants the plain path
 * (`std::filesystem` and `java.io.File` both reject the scheme). Idempotent.
 */
export function stripFileUriScheme(p: string): string {
  if (p.startsWith('file://')) return p.slice('file://'.length);
  if (p.startsWith('file:/')) return p.slice('file:'.length);
  return p;
}
