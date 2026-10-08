/**
 * JSI fast-path bridge for body reads AND blob writes.
 *
 * ## Read path - `CachedMedia.data() / .text() / .json()`
 *
 * Three-tier priority chain - first available branch wins, re-checked
 * on every call (so an async install completing after JS startup is
 * picked up automatically):
 *
 *   1. JSI fast path (`globalThis.__mc_readBytes`)
 *      - Installed by the native module via two complementary paths:
 *          a. Synchronous, on `tryInstallJSI()` - old arch (Paper) and
 *             new arch with the legacy bridge present, where the
 *             runtime is reachable via `RCTBridge.runtime`
 *             (iOS) / `javaScriptContextHolder` (Android).
 *          b. Eager, scheduled from `getTurboModule:` via the
 *             TurboModule `CallInvoker` - covers **new arch
 *             bridgeless** (iOS), where `RCTBridge` is nil and (a)
 *             returns false. The lambda runs on the JS thread before
 *             user code reaches its first awaited body read.
 *      - Zero-copy: returns an `ArrayBuffer` backed by an mmap'd C++
 *        buffer.
 *
 *   2. Native bridge fallback (`nm.readBytes(instanceId, cacheKey)`)
 *      - Standard async TurboModule / RCT_EXPORT_METHOD returning a
 *        base64 string. JS decodes once on receipt.
 *      - Always correct - works on every RN runtime that loads the
 *        TurboModule, including the (rare) microsecond window between
 *        module construction and the eager async JSI install landing.
 *      - Slower than JSI (+33% transit, base64 decode in JS); strictly a
 *        safety net.
 *
 *   3. `fetch(src)` last-resort
 *      - Used when the native module isn't installed at all (vanilla web
 *        unit tests, Capacitor-style WebViews where local schemes work).
 *      - Does NOT work for `file://` on RN - the bridge fallback covers
 *        RN comprehensively.
 *
 * ## Write path - `MediaCache.put(url, bytes, options)`
 *
 * Two-tier dispatch - symmetric mirror of the read fast path:
 *
 *   1. JSI fast path (`globalThis.__mc_writeBytes`)
 *      - Same two install vectors as `__mc_readBytes` (sync `installJSI`
 *        for paper / bridge-ful new arch, eager via `CallInvoker` for
 *        bridgeless new arch). Resolves the cache instance via the
 *        process-wide `mediacache::rn::InstanceRegistry` (populated
 *        from the platform module's `create()` / `destroy()` paths).
 *      - Zero-copy: reads the JS-heap `ArrayBuffer` directly via
 *        `jsi::ArrayBuffer::data(rt)`. No base64, no JSON marshalling.
 *      - Synchronous on the JS thread - but always strictly faster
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
import { asError, silentLog, type Log } from './logging';
import { LogEvent } from './log-vocabulary';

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

/**
 * Synchronous JSI host fn for a byte-range read. Returns an `ArrayBuffer`
 * (spanning segments) or `null` when the range isn't fully present. The
 * new-arch zero-copy counterpart of the base64 `nm.readRange` bridge fallback.
 */
type ReadRangeJSI = (
  instanceId: number,
  cacheKey: string,
  start: number,
  end: number,
) => ArrayBuffer | null;
/** Synchronous JSI host fn reading a composite member's bytes (or `null`). */
type CompositeReadJSI = (
  instanceId: number,
  parentCacheKey: string,
  memberId: string,
) => ArrayBuffer | null;
/** Synchronous JSI host fn writing a composite member's bytes (zero-copy). */
type CompositeWriteJSI = (
  instanceId: number,
  parentCacheKey: string,
  memberId: string,
  data: ArrayBuffer,
  ttlSec: number,
) => void;

/** Synchronous JSI host fn reading a held body (a result with no file); throws once released. */
type ReadHeldBodyJSI = (token: string) => ArrayBuffer;
/** Returns a host object that frees the held body when it is collected. */
type HoldBodyJSI = (token: string) => object;

declare global {
  // eslint-disable-next-line no-var
  var __mc_readHeldBody: ReadHeldBodyJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_holdBody: HoldBodyJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_readBytes: ReadBytesJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_writeBytes: WriteBytesJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_readRange: ReadRangeJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_compositeReadMember: CompositeReadJSI | undefined;
  // eslint-disable-next-line no-var
  var __mc_compositeWriteMember: CompositeWriteJSI | undefined;
}

interface InstallableNativeModule {
  installJSI?: () => boolean;
}

/** A bound bridge reader: takes a cache key, returns base64-encoded bytes. */
export type BridgeReader = (cacheKey: string) => Promise<string>;

let installAttempted = false;
let installResult = false;

/**
 * Idempotently asks the native module to install the JSI host function.
 * Safe to call from anywhere - repeat calls return the cached result.
 *
 * Returns `true` if the JSI fast path is now active. Returns `false` if
 * the host fn couldn't be installed - body reads will go through the
 * bridge fallback (`nm.readBytes`), which is always correct.
 */
export function tryInstallJSI(nm: InstallableNativeModule, log: Log = silentLog): boolean {
  if (installAttempted) return installResult;
  installAttempted = true;

  if (typeof nm.installJSI !== 'function') {
    installResult = false;
    log.debug(LogEvent.configOptionDowngraded, { field: 'jsi', reason: 'not-implemented' });
    return false;
  }

  try {
    installResult = nm.installJSI() === true && typeof globalThis.__mc_readBytes === 'function';
    if (!installResult) {
      log.debug(LogEvent.configOptionDowngraded, { field: 'jsi', reason: 'install-declined' });
    }
  } catch (error) {
    // The fallback is transparent and correct, so this is not a failure - but
    // it is the difference between reads costing a pointer dereference and
    // costing a base64 round-trip through the bridge, which is worth knowing
    // before someone goes looking for the slowdown elsewhere.
    installResult = false;
    log.warn(LogEvent.configOptionDowngraded, {
      field: 'jsi',
      reason: 'install-threw',
      error: asError(error),
    });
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
 * deliberately do NOT silently fall back to the bridge - the error
 * reflects a real corruption / lifecycle bug the caller needs to see.
 *
 * @param src           The `file://`-or-http(s) URI the native get() returned.
 * @param cacheKey           The canonical cache key - used for bridge reads.
 * @param bridgeReader  Optional async base64 reader bound to the current
 *                      cache instance. Pass `undefined` for environments
 *                      with no native module (web unit tests, Capacitor).
 */
export async function readCachedBytes(
  src: string,
  cacheKey: string,
  bridgeReader?: BridgeReader,
): Promise<ArrayBuffer> {
  // Tier 1: JSI fast path - it maps a file, so an empty `src` (a storage
  // adapter that keeps no files) goes to the bridge, which reads the store.
  if (src && typeof globalThis.__mc_readBytes === 'function') {
    const path = src.startsWith('file://') ? src.slice('file://'.length) : src;
    return globalThis.__mc_readBytes(path);
  }
  // Tier 2: native bridge fallback (RN, both arches, all engines).
  if (bridgeReader) {
    const b64 = await bridgeReader(cacheKey);
    return base64ToArrayBuffer(b64);
  }
  // Tier 3: fetch - last resort, web/Capacitor only. RN's fetch can't
  // resolve `file://` on Android and is iffy on iOS, so this branch is
  // intentionally unreachable on RN once a native module is wired up.
  const res = await fetch(src);
  if (!res.ok) {
    throw new Error(
      `[media-cache] Failed to read cached body for key "${cacheKey}" (src=${src}, status=${res.status})`,
    );
  }
  return res.arrayBuffer();
}

/**
 * Read a body native holds under `token` (a result with no file): JSI `__mc_readHeldBody`,
 * else the base64 bridge. Rejects once the body was released.
 */
export async function readHeldBytes(
  token: string,
  bridge?: (token: string) => Promise<string>,
): Promise<ArrayBuffer> {
  if (typeof globalThis.__mc_readHeldBody === 'function') {
    return globalThis.__mc_readHeldBody(token);
  }
  if (bridge) return base64ToArrayBuffer(await bridge(token));
  throw new Error(`[media-cache] held body unavailable: ${token} - no JSI host fn and no bridge`);
}

const HELD_BODY_KEEPER = Symbol('mediacache.heldBodyKeeper');
const HELD_BODY_TOKEN = Symbol('mediacache.heldBodyToken');

/**
 * Ties the native body under `token` to `owner`: when JS collects `owner`, the
 * keeper goes with it and native frees the body. Without JSI the body lives
 * until `handle.release()` or `cache.release(cacheKey)`.
 */
export function holdBodyWhileReachable(owner: object, token: string): void {
  Object.defineProperty(owner, HELD_BODY_TOKEN, { value: token });
  if (typeof globalThis.__mc_holdBody !== 'function') return;
  Object.defineProperty(owner, HELD_BODY_KEEPER, { value: globalThis.__mc_holdBody(token) });
}

/** The token of the native body `owner` holds, if it is a network-only result. */
export function heldBodyTokenOf(owner: object | null | undefined): string | undefined {
  return owner ? (owner as { [HELD_BODY_TOKEN]?: string })[HELD_BODY_TOKEN] : undefined;
}

/** Bridge fallback for a byte-range read: base64 bytes (or `""` when absent). */
export type RangeBridgeReader = (
  cacheKey: string,
  start: number,
  end: number,
) => Promise<string>;

/**
 * Read a byte range `[start,end)` into an `ArrayBuffer` via the two-tier
 * dispatch (JSI `__mc_readRange` zero-copy fast path → base64 bridge fallback).
 * Returns `null` when the range isn't fully present. Mirrors
 * {@link readCachedBytes} for whole-entry reads.
 */
export async function readRangeBytes(
  instanceId: number,
  cacheKey: string,
  start: number,
  end: number,
  bridge?: RangeBridgeReader,
): Promise<ArrayBuffer | null> {
  if (typeof globalThis.__mc_readRange === 'function') {
    return globalThis.__mc_readRange(instanceId, cacheKey, start, end);
  }
  if (bridge) {
    const b64 = await bridge(cacheKey, start, end);
    return b64 ? base64ToArrayBuffer(b64) : null;
  }
  return null;
}

/** Bridge fallback for a composite member read: base64 bytes (`""` = absent). */
export type CompositeReadBridge = (
  parentCacheKey: string,
  memberId: string,
) => Promise<string>;
/** Bridge fallback for a composite member write: base64-encoded bytes. */
export type CompositeWriteBridge = (
  parentCacheKey: string,
  memberId: string,
  dataBase64: string,
  ttlSec: number,
) => Promise<void>;

/**
 * Read a composite member's bytes via JSI `__mc_compositeReadMember` (zero-copy)
 * or the base64 bridge fallback. Returns `null` when not fully present.
 */
export async function compositeReadBytes(
  instanceId: number,
  parentCacheKey: string,
  memberId: string,
  bridge?: CompositeReadBridge,
): Promise<ArrayBuffer | null> {
  if (typeof globalThis.__mc_compositeReadMember === 'function') {
    return globalThis.__mc_compositeReadMember(instanceId, parentCacheKey, memberId);
  }
  if (bridge) {
    const b64 = await bridge(parentCacheKey, memberId);
    return b64 ? base64ToArrayBuffer(b64) : null;
  }
  return null;
}

/**
 * Write a composite member's bytes via JSI `__mc_compositeWriteMember`
 * (zero-copy) or the base64 bridge fallback.
 */
export async function compositeWriteBytes(
  instanceId: number,
  parentCacheKey: string,
  memberId: string,
  data: ArrayBuffer,
  ttlSec: number,
  encodeBase64: (bytes: Uint8Array) => string,
  bridge?: CompositeWriteBridge,
): Promise<void> {
  if (typeof globalThis.__mc_compositeWriteMember === 'function') {
    globalThis.__mc_compositeWriteMember(instanceId, parentCacheKey, memberId, data, ttlSec);
    return;
  }
  if (bridge) {
    await bridge(parentCacheKey, memberId, encodeBase64(new Uint8Array(data)), ttlSec);
    return;
  }
  throw new Error(
    `[media-cache] composite write unavailable for member "${memberId}" - no JSI host fn and no bridge`,
  );
}
