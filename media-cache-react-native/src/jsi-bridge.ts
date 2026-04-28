/**
 * Optional JSI fast path for `CachedMedia.data() / .text() / .json()`.
 *
 * When the native module successfully installs a JSI host function on
 * `globalThis.__mc_readBytes(path: string): ArrayBuffer`, body methods
 * read straight from disk in a single zero-copy native call instead of
 * going through `fetch(src)` (which hops through RN's networking layer
 * and copies bytes twice).
 *
 * Availability matrix:
 *   - RN new arch (Bridgeless / TurboModules) + Hermes      → JSI fast path
 *   - RN old arch (Paper) + Hermes                          → JSI fast path
 *   - JSC (any arch)                                        → fetch fallback
 *   - RN Web                                                → fetch fallback
 *   - Native install threw                                  → fetch fallback
 *
 * The fallback is always correct; the JSI path is purely an optimisation.
 *
 * Test seam: tests can directly assign / clear `globalThis.__mc_readBytes`
 * without touching the native module.
 */

type ReadBytesJSI = (path: string) => ArrayBuffer;

declare global {
  // eslint-disable-next-line no-var
  var __mc_readBytes: ReadBytesJSI | undefined;
}

interface InstallableNativeModule {
  installJSI?: () => boolean;
}

let installAttempted = false;
let installResult = false;

/**
 * Idempotently asks the native module to install the JSI host function.
 * Safe to call from anywhere — repeat calls return the cached result.
 *
 * Returns `true` if the JSI fast path is now active (i.e. subsequent
 * `attachBodyMethods()` reads will go through `globalThis.__mc_readBytes`).
 *
 * Returns `false` on old arch without JSI install support, on JSC, on web,
 * or if the native install threw — in any of which body methods will
 * silently fall back to `fetch(src)` (which is always correct).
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
    // Native install threw — surface nothing, fall back to fetch transparently.
    installResult = false;
  }
  return installResult;
}

/** True iff the JSI host function is installed and ready to call. */
export function isJSIBindingInstalled(): boolean {
  return typeof globalThis.__mc_readBytes === 'function';
}

/**
 * Test-only: forget that we tried to install. Subsequent `tryInstallJSI`
 * calls will retry the native install. Does NOT clear `globalThis.__mc_readBytes`.
 */
export function __resetJSIInstallStateForTests(): void {
  installAttempted = false;
  installResult = false;
}

/**
 * Read the bytes of a cached entry into an `ArrayBuffer`, preferring the
 * JSI fast path when available and falling back to `fetch(src)` otherwise.
 *
 * If the JSI path is installed but throws at call-time (e.g. file moved
 * out from under us between the native `get()` and the body read), we
 * deliberately do NOT silently fall back to `fetch` — the error reflects
 * a real corruption / lifecycle bug the caller needs to see.
 */
export async function readCachedBytes(src: string, key: string): Promise<ArrayBuffer> {
  if (typeof globalThis.__mc_readBytes === 'function') {
    const path = src.startsWith('file://') ? src.slice('file://'.length) : src;
    return globalThis.__mc_readBytes(path);
  }
  const res = await fetch(src);
  if (!res.ok) {
    throw new Error(
      `[media-cache] Failed to read cached body for key "${key}" (src=${src}, status=${res.status})`,
    );
  }
  return res.arrayBuffer();
}
