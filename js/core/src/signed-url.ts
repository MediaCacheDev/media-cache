import type { SignedUrlResolver, SignedUrlResult } from "./types.js";
import { createNamespacedLogger } from "./log.js";

const log = createNamespacedLogger("signed-url");

const REFRESH_BUFFER_MS = 30_000;

/**
 * Normalize the return value of a {@link SignedUrlResolver}: if the resolver
 * omitted `expiresAt`, attempt to auto-parse it from common signed-URL
 * query-string formats. Pass-through for fully-populated results.
 */
export function normalizeResolverResult(
  result: SignedUrlResult
): SignedUrlResult {
  return {
    url: result.url,
    expiresAt: result.expiresAt ?? parseSignedUrlExpiry(result.url),
  };
}

/**
 * Determine whether a cached signed URL needs refreshing.
 * Returns true if the signed URL is expired or within the refresh buffer.
 */
export function isSignedUrlExpired(expiresAt: number | null | undefined): boolean {
  if (expiresAt == null) return false;
  return Date.now() >= expiresAt - REFRESH_BUFFER_MS;
}

/**
 * Resolve a signed URL, with proactive refresh if we know the expiry.
 * Returns the current URL if still valid, or re-resolves if expired/about-to-expire.
 */
export async function resolveSignedUrl(
  key: string,
  resolver: SignedUrlResolver,
  cachedUrl?: string | null,
  cachedExpiresAt?: number | null
): Promise<SignedUrlResult> {
  if (cachedUrl && !isSignedUrlExpired(cachedExpiresAt)) {
    return { url: cachedUrl, expiresAt: cachedExpiresAt ?? undefined };
  }

  log.debug("Resolving fresh signed URL for", key);
  const raw = await resolver(key);
  return normalizeResolverResult(raw);
}

/**
 * Attempt to parse expiry from known signed URL query string formats.
 *
 * Supported providers:
 * - AWS S3: `X-Amz-Date` + `X-Amz-Expires`
 * - Google Cloud Storage: `X-Goog-Expires` + `X-Goog-Date`
 * - Azure Blob Storage: `se` (SAS token expiry)
 * - Cloudflare: `exp` (unix timestamp)
 *
 * Returns epoch timestamp (ms) or undefined.
 */
export function parseSignedUrlExpiry(url: string): number | undefined {
  try {
    const params = new URL(url).searchParams;

    // AWS S3: X-Amz-Date (ISO 8601 compact) + X-Amz-Expires (seconds)
    const amzDate = params.get("X-Amz-Date");
    const amzExpires = params.get("X-Amz-Expires");
    if (amzDate && amzExpires) {
      const parsed = parseAmzDate(amzDate);
      if (parsed) {
        return parsed + parseInt(amzExpires, 10) * 1000;
      }
    }

    // Google Cloud Storage: X-Goog-Date + X-Goog-Expires (seconds)
    const googDate = params.get("X-Goog-Date");
    const googExpires = params.get("X-Goog-Expires");
    if (googDate && googExpires) {
      const parsed = parseAmzDate(googDate);
      if (parsed) {
        return parsed + parseInt(googExpires, 10) * 1000;
      }
    }

    // Azure Blob SAS: `se` (ISO 8601 datetime)
    const azureSe = params.get("se");
    if (azureSe) {
      const t = new Date(azureSe).getTime();
      if (!isNaN(t)) return t;
    }

    // Cloudflare/generic: `exp` (unix timestamp in seconds)
    const exp = params.get("exp");
    if (exp) {
      const t = parseInt(exp, 10);
      if (!isNaN(t)) return t * 1000;
    }
  } catch {
    // Not a valid URL — no expiry to parse
  }

  return undefined;
}

/**
 * Parse AWS/GCS compact ISO 8601 date format: 20231215T120000Z
 */
function parseAmzDate(value: string): number | null {
  const match = value.match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
  );
  if (!match) return null;
  const iso = `${match[1]}-${match[2]}-${match[3]}T${match[4]}:${match[5]}:${match[6]}Z`;
  const t = new Date(iso).getTime();
  return isNaN(t) ? null : t;
}
