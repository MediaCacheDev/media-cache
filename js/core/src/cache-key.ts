import type {
  CacheRequestOptions,
  HttpMethod,
  MediaCacheConfig,
  NamingStrategy,
  StorageLayout,
} from "./types.js";
import { silentLog, type Log } from "./logging/index.js";

/**
 * Resolves the cache key for a given URL and request options.
 *
 * Key resolution order:
 * 1. Explicit `cacheKey` option - highest priority
 * 2. Derived from URL using `includeQueryString` (per-request > global config > true)
 * 3. For non-GET methods without explicit cacheKey, warn
 */
export function resolveCacheKey(
  url: string,
  options?: CacheRequestOptions,
  // Only `includeQueryString` is read, and saying so lets a caller that holds
  // just the cache's settings - the Capacitor web shim, which keeps the
  // resolved config beside each engine handle - pass them without a cast. A
  // full `MediaCacheConfig` still satisfies this.
  debugOrConfig?: boolean | Pick<MediaCacheConfig, "includeQueryString">,
  log: Log = silentLog
): string {
  if (options?.cacheKey) {
    return options.cacheKey;
  }

  const method: HttpMethod = options?.method ?? "GET";

  if (method !== "GET" && method !== "HEAD") {
    // Two POSTs to one URL with different bodies are different resources, but
    // the derived key can only see the URL, so they will collide and serve each
    // other's response. Nothing fails visibly, which is why this is said out loud.
    log.warn("api.misuse", {
      method,
      url,
      reason: "derived-key-for-body-request",
      message: `${method} without an explicit cacheKey: requests with different bodies will share one cache entry. Pass options.cacheKey to separate them.`,
    });
  }

  const globalInclude = typeof debugOrConfig === "object" ? debugOrConfig.includeQueryString : undefined;
  const includeQs = options?.includeQueryString ?? globalInclude ?? true;

  return normalizeUrl(url, includeQs);
}

/**
 * Normalizes a URL for use as a cache key.
 * By default strips query parameters and fragments to avoid leaking signed tokens.
 * When `includeQueryString` is true, preserves query params (sorted for stability).
 *
 * The key is the URL as a browser would send it - scheme and host lowercased,
 * default port and userinfo dropped, dot segments resolved, and only the
 * characters the URL standard encodes percent-encoded - with the query pieces
 * sorted by name and otherwise left alone. A service worker derives its key
 * from the browser's already-parsed request URL, so the page and the worker
 * must agree on both forms.
 *
 * Written out by hand rather than through `URL`, whose getters React Native
 * does not implement, and kept step for step with `cache_key.cpp` and
 * `cache_key.dart`. `conformance/cache-keys.json` holds the cases all three
 * must agree on. Anything that isn't `scheme://...`, or that the URL standard
 * rejects, comes back unchanged.
 */
export function normalizeUrl(url: string, includeQueryString = false): string {
  const input = url
    .replace(/[\t\n\r]/g, "")
    .replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g, "");
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(input);
  if (!schemeMatch) return url;
  const scheme = schemeMatch[1].toLowerCase();
  const special = SPECIAL_SCHEME_PORTS.has(scheme);

  let start = schemeMatch[0].length;
  if (special && scheme !== "file") {
    while (start < input.length && (input[start] === "/" || input[start] === "\\")) start++;
  }
  let end = start;
  while (end < input.length && !endsAuthority(input[end], special)) end++;
  const authority = parseAuthority(input.slice(start, end), scheme, special);
  if (authority === null) return url;

  let rest = input.slice(end);
  const hashAt = rest.indexOf("#");
  if (hashAt >= 0) rest = rest.slice(0, hashAt);
  const queryAt = rest.indexOf("?");
  const rawPath = queryAt >= 0 ? rest.slice(0, queryAt) : rest;
  const path = normalizePath(special ? rawPath.replace(/\\/g, "/") : rawPath, special);

  const base = `${scheme}://${authority}${path}`;
  if (!includeQueryString || queryAt < 0) return base;
  const query = normalizeQuery(rest.slice(queryAt + 1), special);
  return query ? `${base}?${query}` : base;
}

/** Schemes the URL standard calls "special", with their default ports. */
const SPECIAL_SCHEME_PORTS = new Map([
  ["http", "80"],
  ["https", "443"],
  ["ws", "80"],
  ["wss", "443"],
  ["ftp", "21"],
  ["file", ""],
]);

// The URL standard's percent-encode sets, less the C0 controls and non-ASCII
// that every set encodes. `#` and `?` can't reach a path, nor `#` a query, but
// they're listed so each set reads as the standard's.
const PATH_ENCODE_SET = ' "#<>?`{}';
const QUERY_ENCODE_SET = ' "#<>';
const SPECIAL_QUERY_ENCODE_SET = ` "#<>'`;

function endsAuthority(ch: string, special: boolean): boolean {
  return ch === "/" || ch === "?" || ch === "#" || (special && ch === "\\");
}

/** `host[:port]` for the key, or `null` where the URL standard fails the parse. */
function parseAuthority(authority: string, scheme: string, special: boolean): string | null {
  const at = authority.lastIndexOf("@");
  if (at >= 0 && scheme === "file") return null;
  const hostPort = at >= 0 ? authority.slice(at + 1) : authority;

  let rawHost: string;
  let rawPort: string | undefined;
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    if (close < 0) return null;
    rawHost = hostPort.slice(0, close + 1);
    const after = hostPort.slice(close + 1);
    if (after && !after.startsWith(":")) return null;
    rawPort = after ? after.slice(1) : undefined;
  } else {
    const colon = hostPort.indexOf(":");
    rawHost = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
    rawPort = colon >= 0 ? hostPort.slice(colon + 1) : undefined;
  }

  let port = "";
  if (rawPort) {
    if (!/^[0-9]+$/.test(rawPort) || scheme === "file") return null;
    const n = Number(rawPort);
    if (n > 65535) return null;
    port = String(n);
    if (special && SPECIAL_SCHEME_PORTS.get(scheme) === port) port = "";
  }

  const host = special ? specialHost(rawHost, scheme) : opaqueHost(rawHost);
  if (host === null) return null;
  if (host === "" && (port || (special && scheme !== "file"))) return null;
  return port ? `${host}:${port}` : host;
}

function specialHost(raw: string, scheme: string): string | null {
  const bracketed = raw.startsWith("[");
  if (!bracketed && /[\u0000-\u0020<>\[\]^|\u007f]/.test(raw)) return null;
  const parsed = bracketed || needsFullHostParse(raw) ? platformHost(raw) : undefined;
  if (parsed === null) return null;
  const host = parsed ?? raw.replace(/[A-Z]+/g, (s) => s.toLowerCase());
  return scheme === "file" && host === "localhost" ? "" : host;
}

function opaqueHost(raw: string): string | null {
  if (!raw.startsWith("[") && /[\u0000 <>\[\]^|]/.test(raw)) return null;
  return percentEncode(raw, "");
}

/**
 * Non-ASCII hosts (IDNA), `%` escapes, and IPv4 shorthand like `127.1` need
 * the standard's full host parser. C++ and Dart keep these as written, bar
 * ASCII case - a known gap, left out of the conformance cases.
 */
function needsFullHostParse(host: string): boolean {
  if (/[^\u0021-\u007e]|%/.test(host)) return true;
  const labels = host.replace(/\.$/, "").split(".");
  return /^(0x[0-9a-f]*|[0-9]+)$/i.test(labels[labels.length - 1]);
}

let hasWorkingUrl: boolean | undefined;

/**
 * The platform's canonical form of a special host: `undefined` when this
 * runtime has no working `URL` (React Native's getters throw), `null` when the
 * host is invalid.
 */
function platformHost(host: string): string | null | undefined {
  if (hasWorkingUrl === undefined) {
    try {
      hasWorkingUrl = typeof URL !== "undefined" && new URL("http://A.b/").hostname === "a.b";
    } catch {
      hasWorkingUrl = false;
    }
  }
  if (!hasWorkingUrl) return undefined;
  try {
    return new URL(`http://${host}/`).hostname;
  } catch {
    return null;
  }
}

function normalizePath(path: string, special: boolean): string {
  if (path === "") return special ? "/" : "";
  const segments = path.slice(1).split("/");
  const out: string[] = [];
  segments.forEach((segment, i) => {
    const last = i === segments.length - 1;
    const lower = segment.toLowerCase();
    if (lower === ".." || lower === ".%2e" || lower === "%2e." || lower === "%2e%2e") {
      out.pop();
      if (last) out.push("");
    } else if (lower === "." || lower === "%2e") {
      if (last) out.push("");
    } else {
      out.push(percentEncode(segment, PATH_ENCODE_SET));
    }
  });
  return `/${out.join("/")}`;
}

/** Pieces sorted by name - the bytes before the first `=` - stably, so repeated names keep their order. */
function normalizeQuery(query: string, special: boolean): string {
  const pieces = percentEncode(query, special ? SPECIAL_QUERY_ENCODE_SET : QUERY_ENCODE_SET)
    .split("&")
    .filter(Boolean)
    .map((piece, index) => {
      const eq = piece.indexOf("=");
      return { piece, name: eq >= 0 ? piece.slice(0, eq) : piece, index };
    });
  pieces.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.index - b.index));
  return pieces.map((p) => p.piece).join("&");
}

/** Encodes C0 controls, non-ASCII (as UTF-8), and `set`; existing `%XX` escapes are left alone. */
function percentEncode(s: string, set: string): string {
  let out = "";
  for (const ch of s) {
    const cp = ch.codePointAt(0)!;
    if (cp < 0x20 || cp > 0x7e) {
      try {
        out += encodeURIComponent(ch);
      } catch {
        out += "%EF%BF%BD";
      }
    } else if (set.includes(ch)) {
      out += `%${cp.toString(16).toUpperCase().padStart(2, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Derives a filename from a URL and options.
 *
 * Resolution order:
 * 1. Explicit `options.filename` - wins regardless of `naming`.
 * 2. Per-call `options.naming` - `"uuid"` mints a UUID with the URL's
 *    extension; `"original"` and `"custom"` (without `filename`) fall
 *    through to the URL basename.
 * 3. `cacheConfig.defaultNaming` - same semantics as (2), used only
 *    when the per-call `naming` is absent.
 * 4. URL basename (default behaviour).
 */
export function resolveFilename(
  url: string,
  options?: CacheRequestOptions,
  cacheConfig?: { defaultNaming?: NamingStrategy }
): string {
  if (options?.filename) {
    return options.filename;
  }

  const effectiveNaming: NamingStrategy | undefined =
    options?.naming ?? cacheConfig?.defaultNaming;

  if (effectiveNaming === "uuid") {
    return `${generateUuid()}${getExtension(url)}`;
  }

  return extractFilename(url);
}

function extractFilename(url: string): string {
  try {
    const parsed = new URL(url);
    const segments = parsed.pathname.split("/");
    const last = segments[segments.length - 1];
    return last || "unnamed";
  } catch {
    const segments = url.split("/");
    return segments[segments.length - 1] || "unnamed";
  }
}

function getExtension(url: string): string {
  const filename = extractFilename(url);
  const dot = filename.lastIndexOf(".");
  return dot >= 0 ? filename.slice(dot) : "";
}

function generateUuid(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

// ────────────────────────────────────────────────────────────────────────────
// Storage layout helpers
//
// The cacheKey is the *logical* identity of an entry (what the index uses for
// lookup). The functions below map that logical key + chosen filename into a
// *physical* relative path beneath the resolved cache root.
//
// All return values are POSIX-style relative paths (`/` separator, no leading
// `/`). Callers (Node FS adapter, libmediacache C++ engine, OPFS, IDB, web
// Cache API) join these onto their own root or convert separators as needed.
// ────────────────────────────────────────────────────────────────────────────

/**
 * Sanitises a single path segment so it is safe on every platform's filesystem
 * (Windows reserved chars, POSIX null bytes, leading dots that hide files).
 * Slashes inside `seg` are *not* preserved - use {@link mirrorPath} to keep the
 * hierarchy.
 */
export function sanitizeKeySegment(seg: string): string {
  if (!seg) return "_";
  let out = seg.replace(/[<>:"|?*\\\u0000-\u001f\x7f]/g, "_");
  if (out === "." || out === "..") out = "_";
  return out;
}

/**
 * `"mirror"` layout - sanitised cacheKey path segments preserved as folder
 * hierarchy.
 *
 * Behaviour:
 *   - URL-shaped key: scheme stripped; each path segment becomes a folder.
 *   - Empty `filename` -> URL's last segment is used as the file name, so
 *     `cdn.com/team/img.png` lands at `<base>/cdn.com/team/img.png`.
 *     Falls back to `data.bin` only when the key has no path segments at
 *     all (e.g. URL-less custom key).
 *   - Explicit `filename` matching the URL basename -> same as empty.
 *   - Explicit `filename` that differs -> the URL basename is REPLACED
 *     (not turned into a folder), so `cdn.com/team/img.png` + filename
 *     `hero.png` lands at `<base>/cdn.com/team/hero.png`. This avoids
 *     file-vs-folder collisions when a key is later renamed.
 */
export function mirrorPath(key: string, filename: string): string {
  const stripped = key.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
  const segments = stripped
    .split("/")
    .filter(Boolean)
    .map(sanitizeKeySegment);

  if (segments.length === 0) {
    return sanitizeKeySegment(filename || "data.bin");
  }

  const urlBasename = segments[segments.length - 1];
  const safeFilename = filename ? sanitizeKeySegment(filename) : urlBasename;
  const parent = segments.slice(0, -1);
  return [...parent, safeFilename].join("/");
}

/**
 * `"flat"` layout - single-directory layout, basename only.
 *
 * Returns just `<safeFilename>`. When the same `filename` would be shared by
 * two distinct keys (collision), pass the key in via {@link flatPathSafe} to
 * get a deterministic hash-suffixed variant. The plain `flatPath` is the raw
 * lookup the storage adapter performs first.
 */
export function flatPath(_key: string, filename: string): string {
  return sanitizeKeySegment(filename || "data.bin");
}

/**
 * Collision-safe variant of {@link flatPath}: appends `-<8-hex-chars>` of the
 * key's hash before the extension when callers detect a basename clash.
 *
 * Pure helper - adapters call it after observing that the plain `flatPath`
 * would overwrite an entry stored under a different key.
 */
export function flatPathSafe(key: string, filename: string): string {
  const base = sanitizeKeySegment(filename || "data.bin");
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  return `${stem}-${shortHash(key)}${ext}`;
}

/**
 * `"hashed"` layout - `<fnv1a64-hex(key)>/<filename>`. Mirrors the original
 * libmediacache C++ on-disk layout, ported to JS so all bindings agree.
 */
export function hashedPath(key: string, filename: string): string {
  return `${fnv1a64Hex(key)}/${sanitizeKeySegment(filename || "data.bin")}`;
}

/**
 * Layout dispatcher - single entry point used by every storage adapter so
 * the per-mode logic lives in one place.
 */
export function resolvePhysicalPath(
  layout: StorageLayout,
  key: string,
  filename: string
): string {
  switch (layout) {
    case "flat":
      return flatPath(key, filename);
    case "hashed":
      return hashedPath(key, filename);
    case "mirror":
    default:
      return mirrorPath(key, filename);
  }
}

// ─── internal hashing ──────────────────────────────────────────────────────

/**
 * FNV-1a 64-bit, returned as 16 hex chars. Matches the libmediacache C++
 * `RangeStore::hashKey` implementation so the JS-side `hashed` layout is
 * byte-for-byte identical to the native engine's directory names.
 *
 * No BigInt: React Native's JavaScriptCore on Android has none, and a BigInt
 * literal anywhere in the bundle fails the parse of the whole app there. The
 * 64-bit state is four 16-bit limbs instead (`h0` least significant). The
 * prime is 2^40 + 0x1b3, so a multiply is each limb times 0x1b3 plus the
 * state shifted left 40 bits - of which only `h0` and `h1` survive the mod
 * 2^64 - and no intermediate exceeds 2^27.
 */
export function fnv1a64Hex(input: string): string {
  // Hash the UTF-8 byte sequence (not UTF-16 code units) so the result is
  // byte-for-byte identical to libmediacache's `fnv1a64(std::string)`, which
  // walks `unsigned char` over a UTF-8 byte buffer.
  const bytes =
    typeof TextEncoder !== "undefined"
      ? new TextEncoder().encode(input)
      : utf8EncodeFallback(input);
  // Offset basis 0xcbf29ce484222325.
  let h0 = 0x2325;
  let h1 = 0x8422;
  let h2 = 0x9ce4;
  let h3 = 0xcbf2;
  for (let i = 0; i < bytes.length; i++) {
    h0 ^= bytes[i];
    const t0 = h0 * 0x1b3;
    let t1 = h1 * 0x1b3;
    let t2 = h2 * 0x1b3 + (h0 << 8);
    const t3 = h3 * 0x1b3 + (h1 << 8);
    t1 += t0 >>> 16;
    t2 += t1 >>> 16;
    h0 = t0 & 0xffff;
    h1 = t1 & 0xffff;
    h2 = t2 & 0xffff;
    h3 = (t3 + (t2 >>> 16)) & 0xffff;
  }
  return [h3, h2, h1, h0].map((limb) => limb.toString(16).padStart(4, "0")).join("");
}

function utf8EncodeFallback(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    let c = s.charCodeAt(i);
    if (c < 0x80) {
      out.push(c);
    } else if (c < 0x800) {
      out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    } else if (c >= 0xd800 && c <= 0xdbff && i + 1 < s.length) {
      const lo = s.charCodeAt(++i);
      c = 0x10000 + (((c - 0xd800) << 10) | (lo - 0xdc00));
      out.push(
        0xf0 | (c >> 18),
        0x80 | ((c >> 12) & 0x3f),
        0x80 | ((c >> 6) & 0x3f),
        0x80 | (c & 0x3f),
      );
    } else {
      out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
    }
  }
  return new Uint8Array(out);
}

function shortHash(input: string): string {
  return fnv1a64Hex(input).slice(0, 8);
}
