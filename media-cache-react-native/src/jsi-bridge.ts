/**
 * JSI fast-path bridge for body reads AND blob writes.
 *
 * ## Read path — `CachedMedia.data() / .text() / .json()`
 *
 * Three-tier priority chain — first available branch wins, re-checked
 * on every call (so an async install completing after JS startup is
 * picked up automatically):
 *
 *   1. JSI fast path (`globalThis.__mc_readBytes`)
 *      - Installed by the native module via two complementary paths:
 *          a. Synchronous, on `tryInstallJSI()` — old arch (Paper) and
 *             new arch with the legacy bridge present, where the
 *             runtime is reachable via `RCTBridge.runtime`
 *             (iOS) / `javaScriptContextHolder` (Android).
 *          b. Eager, scheduled from `getTurboModule:` via the
 *             TurboModule `CallInvoker` — covers **new arch
 *             bridgeless** (iOS), where `RCTBridge` is nil and (a)
 *             returns false. The lambda runs on the JS thread before
 *             user code reaches its first awaited body read.
 *      - Zero-copy: returns an `ArrayBuffer` backed by an mmap'd C++
 *        buffer.
 *
 *   2. Native bridge fallback (`nm.readBytes(instanceId, key)`)
 *      - Standard async TurboModule / RCT_EXPORT_METHOD returning a
 *        base64 string. JS decodes once on receipt.
 *      - Always correct — works on every RN runtime that loads the
 *        TurboModule, including the (rare) microsecond window between
 *        module construction and the eager async JSI install landing.
 *      - Slower than JSI (+33% transit, base64 decode in JS); strictly a
 *        safety net.
 *
 *   3. `fetch(src)` last-resort
 *      - Used when the native module isn't installed at all (vanilla web
 *        unit tests, Capacitor-style WebViews where local schemes work).
 *      - Does NOT work for `file://` on RN — the bridge fallback covers
 *        RN comprehensively.
 *
 * ## Write path — `MediaCache.put(url, bytes, options)`
 *
 * Two-tier dispatch — symmetric mirror of the read fast path:
 *
 *   1. JSI fast path (`globalThis.__mc_writeBytes`)
 *      - Same two install vectors as `__mc_readBytes` (sync `installJSI`
 *        for paper / bridge-ful new arch, eager via `CallInvoker` for
 *        bridgeless new arch). Resolves the cache instance via the
 *        process-wide `mediacache::rn::InstanceRegistry` (populated
 *        from the platform module's `create()` / `destroy()` paths).
 *      - Zero-copy: reads the JS-heap `ArrayBuffer` directly via
 *        `jsi::ArrayBuffer::data(rt)`. No base64, no JSON marshalling.
 *      - Synchronous on the JS thread — but always strictly faster
 *        than the bridge fallback (which also blocks the JS thread on
 *        the base64 encode before the bridge round-trip).
 *
 *   2. Native bridge fallback (`nm.put(instanceId, url, base64, opts)`)
 *      - JS encodes bytes to base64, ships as a JSON string, native
 *        decodes. Same wire shape on both arches and both engines.
 *      - Used whenever the JSI install hasn't landed yet (rare: the
 *        microsecond window between TurboModule construction and the
 *        eager `CallInvoker` install on bridgeless), or in test
 *        environments that never run the install.
 *
 * Test seam: tests can directly assign / clear
 * `globalThis.__mc_readBytes` and `globalThis.__mc_writeBytes`, and
 * inject a mock `bridgeReader`.
 */

type ReadBytesJSI = (path: string) => ArrayBuffer;
/**
 * Synchronous JSI host fn installed by the native module to skip the
 * base64-over-bridge `put` round-trip. Receives the JS heap
 * `ArrayBuffer` zero-copy, persists into the cache via
 * `mediacache::MediaCache::put`, and returns the resolved cache key.
 *
 * Throws a JS `Error` on validation failure (URL-less + missing
 * cacheKey, unknown instanceId, empty key from native side).
 */
type WriteBytesJSI = (
  instanceId: number,
  urlOrNull: string | null,
  data: ArrayBuffer,
  options: Record<string, unknown>,
) => string;

declare global {
  // eslint-disable-next-line no-var
  var __mc_readBytes: ReadBytesJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_writeBytes: WriteBytesJSI | undefined;
}

interface InstallableNativeModule {
  installJSI?: () => boolean;
}

/** A bound bridge reader: takes a cache key, returns base64-encoded bytes. */
export type BridgeReader = (key: string) => Promise<string>;

let installAttempted = false;
let installResult = false;

/**
 * Idempotently asks the native module to install the JSI host function.
 * Safe to call from anywhere — repeat calls return the cached result.
 *
 * Returns `true` if the JSI fast path is now active. Returns `false` if
 * the host fn couldn't be installed — body reads will go through the
 * bridge fallback (`nm.readBytes`), which is always correct.
 */
export function tryInstallJSI(nm: InstallableNativeModule): boolean {
  if (installAttempted) return installResult;
  installAttempted = true;

  if (typeof nm.installJSI !== 'function') {
    installResult = false;
    return false;
  }

  try {
    installResult = nm.installJSI() === true && typeof globalThis.__mc_readBytes === 'function';
  } catch {
    // Native install threw — surface nothing, fall back transparently.
    installResult = false;
  }
  return installResult;
}

/** True iff the JSI read host function is installed and ready to call. */
export function isJSIBindingInstalled(): boolean {
  return typeof globalThis.__mc_readBytes === 'function';
}

/** True iff the JSI write host function is installed and ready to call. */
export function isJSIWriteBindingInstalled(): boolean {
  return typeof globalThis.__mc_writeBytes === 'function';
}

/**
 * Test-only: forget that we tried to install. Subsequent `tryInstallJSI`
 * calls will retry the native install. Does NOT clear
 * `globalThis.__mc_readBytes` or `globalThis.__mc_writeBytes`.
 */
export function __resetJSIInstallStateForTests(): void {
  installAttempted = false;
  installResult = false;
}

/**
 * Decode a base64 string into an `ArrayBuffer`. Uses the platform `atob`
 * when available (Hermes + JSC + web all expose it); pure-JS fallback for
 * exotic runtimes.
 *
 * Exported for unit tests. Hot path: lifted out of `readCachedBytes` so
 * it can be unit-tested directly without round-tripping through a mock
 * native module.
 */
export function base64ToArrayBuffer(b64: string): ArrayBuffer {
  if (typeof atob === 'function') {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out.buffer;
  }
  // Pure-JS fallback. Slower but works without `atob`.
  const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const lookup = new Int8Array(256).fill(-1);
  for (let i = 0; i < ALPHABET.length; i++) lookup[ALPHABET.charCodeAt(i)] = i;
  // Strip padding.
  let len = b64.length;
  while (len > 0 && b64.charCodeAt(len - 1) === 61 /* '=' */) len--;
  const outLen = (len * 3) >> 2;
  const out = new Uint8Array(outLen);
  let o = 0;
  for (let i = 0; i < len; i += 4) {
    const a = lookup[b64.charCodeAt(i)] ?? 0;
    const b = lookup[b64.charCodeAt(i + 1)] ?? 0;
    const c = i + 2 < len ? lookup[b64.charCodeAt(i + 2)] : 0;
    const d = i + 3 < len ? lookup[b64.charCodeAt(i + 3)] : 0;
    out[o++] = (a << 2) | (b >> 4);
    if (o < outLen) out[o++] = ((b & 0x0f) << 4) | (c >> 2);
    if (o < outLen) out[o++] = ((c & 0x03) << 6) | d;
  }
  return out.buffer;
}

/**
 * Read the bytes of a cached entry into an `ArrayBuffer`, walking the
 * three-tier dispatch chain (JSI → native bridge → fetch).
 *
 * If the JSI path is installed but throws at call-time (e.g. file moved
 * out from under us between the native `get()` and the body read), we
 * deliberately do NOT silently fall back to the bridge — the error
 * reflects a real corruption / lifecycle bug the caller needs to see.
 *
 * @param src           The `file://`-or-http(s) URI the native get() returned.
 * @param key           The canonical cache key — used for bridge reads.
 * @param bridgeReader  Optional async base64 reader bound to the current
 *                      cache instance. Pass `undefined` for environments
 *                      with no native module (web unit tests, Capacitor).
 */
export async function readCachedBytes(
  src: string,
  key: string,
  bridgeReader?: BridgeReader,
): Promise<ArrayBuffer> {
  // Tier 1: JSI fast path.
  if (typeof globalThis.__mc_readBytes === 'function') {
    const path = src.startsWith('file://') ? src.slice('file://'.length) : src;
    return globalThis.__mc_readBytes(path);
  }
  // Tier 2: native bridge fallback (RN, both arches, all engines).
  if (bridgeReader) {
    const b64 = await bridgeReader(key);
    return base64ToArrayBuffer(b64);
  }
  // Tier 3: fetch — last resort, web/Capacitor only. RN's fetch can't
  // resolve `file://` on Android and is iffy on iOS, so this branch is
  // intentionally unreachable on RN once a native module is wired up.
  const res = await fetch(src);
  if (!res.ok) {
    throw new Error(
      `[media-cache] Failed to read cached body for key "${key}" (src=${src}, status=${res.status})`,
    );
  }
  return res.arrayBuffer();
}
