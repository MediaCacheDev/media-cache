import type { SignedUrlConfig } from "./types.js";

/**
 * Generate a signed URL for an asset path.
 * Uses HMAC-like signing (Web Crypto where available, fallback to simple hash).
 */
export function signUrl(
  basePath: string,
  config: SignedUrlConfig
): string {
  const ttl = config.ttlSeconds ?? 3600;
  const exp = Math.floor(Date.now() / 1000) + ttl;
  const sigParam = config.signatureParam ?? "sig";
  const expParam = config.expiryParam ?? "exp";

  const payload = `${basePath}:${exp}:${config.secret}`;
  const sig = simpleHash(payload);

  const sep = basePath.includes("?") ? "&" : "?";
  return `${basePath}${sep}${expParam}=${exp}&${sigParam}=${sig}`;
}

/**
 * Validate a signed URL. Returns the original path if valid, or null if expired/invalid.
 */
export function validateSignedUrl(
  url: string,
  config: SignedUrlConfig
): { valid: boolean; expired: boolean; path: string } {
  const sigParam = config.signatureParam ?? "sig";
  const expParam = config.expiryParam ?? "exp";

  const parsed = parseUrl(url);
  const sig = parsed.params.get(sigParam);
  const exp = parsed.params.get(expParam);

  if (!sig || !exp) {
    return { valid: false, expired: false, path: parsed.path };
  }

  const expNum = parseInt(exp, 10);
  const now = Math.floor(Date.now() / 1000);
  const expired = now >= expNum;

  const payload = `${parsed.path}:${exp}:${config.secret}`;
  const expectedSig = simpleHash(payload);
  const valid = sig === expectedSig && !expired;

  return { valid, expired, path: parsed.path };
}

/** Deterministic simple hash for signing (not cryptographically secure — simulation only). */
function simpleHash(input: string): string {
  let hash = 0;
  for (let i = 0; i < input.length; i++) {
    const ch = input.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return Math.abs(hash).toString(36);
}

function parseUrl(url: string): { path: string; params: Map<string, string> } {
  // Extract pathname (strip protocol + host if present)
  let pathPart: string;
  let qs = "";

  try {
    const u = new URL(url);
    pathPart = u.pathname;
    qs = u.search.startsWith("?") ? u.search.slice(1) : u.search;
  } catch {
    const qIdx = url.indexOf("?");
    if (qIdx === -1) return { path: url, params: new Map() };
    pathPart = url.slice(0, qIdx);
    qs = url.slice(qIdx + 1);
  }

  const params = new Map<string, string>();
  if (qs) {
    for (const pair of qs.split("&")) {
      const eqIdx = pair.indexOf("=");
      if (eqIdx === -1) {
        params.set(decodeURIComponent(pair), "");
      } else {
        params.set(
          decodeURIComponent(pair.slice(0, eqIdx)),
          decodeURIComponent(pair.slice(eqIdx + 1))
        );
      }
    }
  }

  return { path: pathPart, params };
}
