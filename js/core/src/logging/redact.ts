/**
 * URL and header redaction. See docs/logging-and-error-handling-design.md §9.
 *
 * We cache *signed* URLs - `resolveSignedUrl` is a first-class config option and
 * 403 re-resolution is a shipped feature. Logging a full URL at debug level would
 * put S3 signatures into someone's log aggregator. So redaction runs in the core
 * before the sink is called, which also means a third-party sink cannot bypass
 * it, and it is on by default rather than something a user has to remember.
 */
import type { LogContext } from "./types.js";

/** Marker left in place of a stripped query string, so it's clear something was removed. */
const STRIPPED = "?…";

/**
 * Strips credentials and the query string, keeping scheme, host and path -
 * enough to identify what was fetched, with nothing that authorises fetching it.
 *
 * `https://cdn.x.com/v/a.mp4?X-Amz-Signature=…` → `https://cdn.x.com/v/a.mp4?…`
 */
export function redactUrl(raw: string): string {
  try {
    const u = new URL(raw);
    // Credentials in userinfo are as sensitive as a signature.
    u.username = "";
    u.password = "";
    const hadQuery = u.search.length > 0;
    return `${u.protocol}//${u.host}${u.pathname}${hadQuery ? STRIPPED : ""}`;
  } catch {
    // Not a parseable absolute URL - a relative path or an app-authored key.
    // Cut at the query separator anyway; a signed path can appear in either.
    const q = raw.indexOf("?");
    return q === -1 ? raw : `${raw.slice(0, q)}${STRIPPED}`;
  }
}

/**
 * Headers that are redacted even when a call site deliberately logs headers.
 * Lowercase, since header names are case-insensitive.
 */
export const REDACTED_HEADERS: ReadonlySet<string> = new Set([
  "authorization",
  "proxy-authorization",
  "cookie",
  "set-cookie",
  "x-amz-security-token",
  "x-amz-credential",
  "x-goog-signature",
]);

export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers)) {
    out[name] = REDACTED_HEADERS.has(name.toLowerCase()) ? "[redacted]" : value;
  }
  return out;
}

/** `url`, and anything else whose name ends in "url" - `manifestUrl`, `baseURL`. */
function isUrlField(cacheKey: string): boolean {
  return cacheKey.length >= 3 && cacheKey.slice(-3).toLowerCase() === "url";
}

/**
 * Whether a field carries something worth stripping.
 *
 * A signature does not only travel in fields called "url": the default cache
 * key *is* the request URL, query string included, so a name-based rule alone
 * leaks it in `cacheKey` on the first signed request. Any value shaped like an
 * absolute URL is therefore treated as one, whatever the field is called.
 *
 * An app-authored key like `video?id=7` has no scheme and is left alone -
 * mangling it would cost correlation and buy no safety.
 */
function needsRedaction(cacheKey: string, value: string): boolean {
  if (!value.includes("?") && !value.includes("@")) return false;
  return isUrlField(cacheKey) || value.includes("://");
}

export type Redactor = (context?: LogContext) => LogContext | undefined;

/**
 * Builds the redactor for a cache. When disabled it is the identity function, so
 * `redactUrls: false` costs nothing beyond the call.
 *
 * Only fields we can reason about are touched: URL-ish fields and `headers`.
 * `error` and `message` are passed through untouched - rewriting an `Error` would
 * destroy its identity and stack, and scrubbing free text is guesswork. The rule
 * for call sites is therefore: put the URL in `url`, not in `message`.
 */
export function createRedactor(enabled: boolean): Redactor {
  if (!enabled) return (context) => context;

  return (context) => {
    if (!context) return context;

    let copy: LogContext | undefined;
    for (const key of Object.keys(context)) {
      const value = context[key];
      if (typeof value === "string" && needsRedaction(key, value)) {
        const redacted = redactUrl(value);
        if (redacted !== value) (copy ??= { ...context })[key] = redacted;
      } else if (key === "headers" && value && typeof value === "object") {
        (copy ??= { ...context })[key] = redactHeaders(value as Record<string, unknown>);
      }
    }
    // Nothing sensitive present: hand back the original and skip the allocation.
    return copy ?? context;
  };
}

/**
 * Renders a path relative to the cache root, so absolute paths - which carry a
 * username on desktop and a container UUID on iOS - stay out of logs.
 */
export function relativizePath(path: string, basePath?: string): string {
  if (!basePath || !path.startsWith(basePath)) return path;
  const rest = path.slice(basePath.length);
  return rest.startsWith("/") ? rest.slice(1) : rest;
}
