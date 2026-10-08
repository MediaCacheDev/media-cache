/// <reference lib="webworker" />
import { cacheKeyToUrl } from "./key-to-url.js";
import { parseRangeHeader, buildRangeResponse } from "./range-utils.js";
import { asError } from "../errors.js";
import { createLog, type Log } from "../logging/index.js";
import { RangeStore, type RangeManifestMeta } from "../range-store.js";
import { DEFAULT_CACHE_NAME } from "../namespaced-storage.js";
import { MCK_QS_PARAM, NETWORK_ONLY_QS_PARAM, isSyntheticStreamUrl } from "../stream-tags.js";
import { isSignedUrlExpired, normalizeResolverResult } from "../signed-url.js";
import type { SWHandlerConfig, SWInstanceConfig, SWRangeStorageConfig } from "./types.js";

const DEFAULT_CONTENT_TYPE = "application/octet-stream";

/** Resolve the real fetch URL for the current key (refresh re-resolves). */
type FetchUrlResolver = (refresh?: boolean) => Promise<string | null>;

function matchesPatterns(
  url: string,
  patterns?: (string | RegExp)[],
): boolean {
  if (!patterns || patterns.length === 0) return true;
  return patterns.some((p) =>
    typeof p === "string" ? url.startsWith(p) : p.test(url),
  );
}

// ── Multi-instance routing ──────────────────────────────────────────────

const MC_QS_PARAM = "__mc";

/**
 * Extract the MediaCache routing tags from a URL: the `__mc` instance tag and
 * the `__mck` custom cache key (set by `cache.stream()` on `handle.src`). Both
 * are stripped from the returned `cleanUrl`.
 *
 * When `cacheKey` is present it overrides the instance's `resolveKey(cleanUrl)`
 * - the SW routes by the page-supplied key, so a custom key or a URL-less
 * (signed) stream works regardless of what the URL looks like.
 *
 * `networkOnly` is set when the `__mcno` tag marks a `network-only` stream,
 * carrying its signed-URL resolver scope if it has one.
 */
export function parseInstanceTag(url: string): {
  instanceName: string | null;
  cacheKey: string | null;
  cleanUrl: string;
  networkOnly: { resolverScope?: "item" | "cache" } | null;
} {
  const qIdx = url.indexOf("?");
  if (qIdx < 0) return { instanceName: null, cacheKey: null, cleanUrl: url, networkOnly: null };

  const hashIdx = url.indexOf("#", qIdx);
  const fragment = hashIdx >= 0 ? url.slice(hashIdx) : "";
  const queryStr = hashIdx >= 0 ? url.slice(qIdx + 1, hashIdx) : url.slice(qIdx + 1);
  const base = url.slice(0, qIdx);

  const params = queryStr.split("&");
  let instanceName: string | null = null;
  let cacheKey: string | null = null;
  let networkOnly: { resolverScope?: "item" | "cache" } | null = null;
  const kept: string[] = [];

  for (const p of params) {
    const eqIdx = p.indexOf("=");
    const key = eqIdx >= 0 ? p.slice(0, eqIdx) : p;
    const value = eqIdx >= 0 ? decodeURIComponent(p.slice(eqIdx + 1)) : "";
    if (key === MC_QS_PARAM) {
      instanceName = value;
    } else if (key === MCK_QS_PARAM) {
      cacheKey = value;
    } else if (key === NETWORK_ONLY_QS_PARAM) {
      networkOnly = value === "item" || value === "cache" ? { resolverScope: value } : {};
    } else {
      kept.push(p);
    }
  }

  const cleanQuery = kept.length > 0 ? `?${kept.join("&")}` : "";
  return { instanceName, cacheKey, cleanUrl: `${base}${cleanQuery}${fragment}`, networkOnly };
}

/**
 * Resolved config for a single request - either from `instances[name]` or
 * the top-level config fields.
 */
interface ResolvedInstanceConfig {
  cacheName: string;
  storage?: { read(cacheKey: string): Promise<ArrayBuffer | null>; readContentType?(cacheKey: string): Promise<string | null> };
  resolveKey: (url: string) => string;
  rangeStorage?: SWRangeStorageConfig;
}

// ── RangeStore-backed range serving (serve-and-fill) ────────────────────

// One RangeStore (+ its adapter) per rangeStorage config (the factory runs once).
interface RangeBackend {
  store: RangeStore;
  adapter: import("../types.js").StorageAdapter;
  /** Namespace prefixes (`${name}::`) discovered on this backend, newest first. */
  namespaces: string[];
}
const rangeStoreCache = new WeakMap<SWRangeStorageConfig, RangeBackend>();

function getRangeBackend(config: SWRangeStorageConfig): RangeBackend {
  let backend = rangeStoreCache.get(config);
  if (!backend) {
    const adapter = config.adapter();
    backend = { store: new RangeStore(adapter), adapter, namespaces: [] };
    rangeStoreCache.set(config, backend);
  }
  return backend;
}

const RANGEMAP_SUFFIX = ":rangemap";
const NS_SEPARATOR = "::";

function hasManifestContent(manifest: RangeManifestLike): boolean {
  return (
    manifest.totalSize != null ||
    manifest.ranges.length > 0 ||
    manifest.fragments.length > 0 ||
    (manifest.segments?.length ?? 0) > 0
  );
}

interface RangeManifestLike {
  totalSize?: number | null;
  ranges: unknown[];
  fragments: unknown[];
  segments?: unknown[];
}

/**
 * Find the physical store key holding `cacheKey`'s streaming manifest.
 *
 * The page-side `MediaCache` namespaces every write with its cache name
 * (`${name}::${cacheKey}`, design §9.2) so eviction/stats budgets stay per-cache -
 * but the SW only knows the logical key from the request URL. Probe order:
 *
 *  1. the raw key (legacy stores written before namespacing);
 *  2. every namespace already discovered on this backend;
 *  3. full discovery: `listCacheKeys()` scanned for `*::${cacheKey}:rangemap` (the
 *     namespace is remembered, so this runs once per cache name, not per
 *     request).
 *
 * Returns the physical key + parsed manifest, or null when no cache has
 * registered this key (→ caller falls through to the network, uncached).
 */
async function resolvePhysicalKey(
  backend: RangeBackend,
  cacheKey: string,
  log: Log,
): Promise<{ physKey: string; manifest: RangeManifestLike } | null> {
  const tryKey = async (
    k: string,
  ): Promise<{ physKey: string; manifest: RangeManifestLike } | null> => {
    try {
      const manifest = await backend.store.getManifest(k);
      return hasManifestContent(manifest) ? { physKey: k, manifest } : null;
    } catch (err) {
      // This runs once per candidate namespace, so a `warn` per miss would be
      // noise; the consequence (we pass the request through to the network) is
      // visible either way.
      log.trace("storage.read_failed", {
        reason: "sw-manifest-probe",
        cacheKey: k,
        error: asError(err),
      });
      return null;
    }
  };

  const direct = await tryKey(cacheKey);
  if (direct) return direct;

  for (const ns of backend.namespaces) {
    const hit = await tryKey(ns + cacheKey);
    if (hit) return hit;
  }

  if (!backend.adapter.listCacheKeys) return null;
  let allCacheKeys: string[];
  try {
    allCacheKeys = await backend.adapter.listCacheKeys();
  } catch (err) {
    log.warn("storage.read_failed", {
      reason: "sw-list-keys",
      cacheKey: cacheKey,
      error: asError(err),
      message: "cannot search for a namespaced manifest; the request goes to the network",
    });
    return null;
  }
  const suffix = NS_SEPARATOR + cacheKey + RANGEMAP_SUFFIX;
  for (const k of allCacheKeys) {
    if (!k.endsWith(suffix)) continue;
    const ns = k.slice(0, k.length - (cacheKey + RANGEMAP_SUFFIX).length);
    const hit = await tryKey(ns + cacheKey);
    if (hit) {
      if (!backend.namespaces.includes(ns)) backend.namespaces.unshift(ns);
      return hit;
    }
  }
  return null;
}

/**
 * Manifest-driven range serving over a `RangeStore`.
 *
 * Returns a `206`/`200` response when the key has a streaming manifest
 * (registered by the main thread's `cache.stream()`), serving cached bytes and
 * **filling** any missing ranges from the network as the player seeks.
 *
 * Returns `null` when no manifest exists for the key, so the caller can fall
 * through to the generic/cache/network paths - a bare `<video src>` that was
 * never streamed is never implicitly cached.
 */
async function serveRangeIfManifest(
  event: FetchEvent,
  config: SWRangeStorageConfig,
  cacheKey: string,
  cleanUrl: string,
  parentLog: Log,
): Promise<Response | null> {
  const backend = getRangeBackend(config);
  const store = backend.store;

  // The manifest may live under the raw key or a page cache's `${ns}::` prefix
  // - every subsequent store op (reads AND fills) must use the physical key so
  // the page and the SW stay in one keyspace.
  const log = parentLog.child({ cacheKey: cacheKey });
  const resolved = await resolvePhysicalKey(backend, cacheKey, log);
  if (!resolved) return null;
  const physKey = resolved.physKey;
  const manifest = resolved.manifest as Awaited<ReturnType<RangeStore["getManifest"]>>;

  // Resolve the real (signed) fetch URL for network fills: reuse the manifest-
  // persisted URL while valid → per-key resolver → (item) client round-trip →
  // cache-level resolver (SW-side, else client round-trip) → the request URL
  // (regular video). Synthetic URL-less srcs have no fetchable origin, so
  // without a resolver/persisted URL fills are impossible.
  // Resolver lookups (`resolveSignedUrlByCacheKey`) stay keyed by the LOGICAL key -
  // the namespace prefix is a storage detail the page never sees.
  const urlFor = makeFetchUrlResolver(store, physKey, cacheKey, cleanUrl, config, event.clientId, log);

  const contentType = manifest.contentType ?? DEFAULT_CONTENT_TYPE;
  let totalSize = manifest.totalSize ?? null;
  const rangeHeader = event.request.headers.get("Range");

  // No Range header → serve the whole file when we know its size.
  if (!rangeHeader) {
    if (totalSize == null) return null;
    const data = await fillAndRead(store, physKey, urlFor, 0, totalSize, totalSize, log);
    if (!data) return null;
    return new Response(data, {
      status: 200,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(data.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  }

  // A concrete totalSize is needed to resolve suffix/open ranges and to build
  // the Content-Range header. Discover it once if the manifest didn't carry it.
  if (totalSize == null) {
    totalSize = await discoverTotalSize(urlFor, log);
    if (totalSize == null) return null;
    await store.setMeta(physKey, { totalSize });
  }

  const range = parseRangeHeader(rangeHeader, totalSize);
  if (!range) return null;

  const data = await fillAndRead(store, physKey, urlFor, range.fromBytes, range.toBytes + 1, totalSize, log);
  if (!data) return null;
  return buildRangeResponse(
    new Blob([data], { type: contentType }),
    range.fromBytes,
    range.toBytes,
    totalSize,
    contentType,
  );
}

/**
 * Build the per-request signed-URL resolver. Resolves once and caches in the
 * manifest (so subsequent fills/sessions reuse it); re-resolves only when asked
 * (after a `401`/`403`) or when the persisted URL is expired/absent.
 *
 * Refresh precedence (most-specific → generic):
 *   1. SW per-key static map (`resolveSignedUrlByCacheKey[cacheKey]`);
 *   2. per-item page resolver via the client round-trip (when the manifest marks
 *      the key `item`-scoped) - out-ranks cache-level so an item key never gets
 *      the wrong URL; if it can't refresh, we do NOT fall to cache-level;
 *   3a. SW-side cache-level `resolveSignedUrl(cacheKey)`, else
 *   3b. page cache-level resolver via the client round-trip;
 *   4. the request URL (regular video) / persisted URL (synthetic).
 */
function makeFetchUrlResolver(
  store: Pick<RangeStore, "getMeta" | "setMeta">,
  physKey: string,
  cacheKey: string,
  cleanUrl: string,
  config: SWRangeStorageConfig,
  clientId: string,
  log: Log,
): FetchUrlResolver {
  let cached: { url: string; expiresAt?: number } | null = null;
  let scope: "item" | "cache" | undefined;
  let metaLoaded = false;

  async function loadMeta(): Promise<void> {
    if (metaLoaded) return;
    try {
      const meta = await store.getMeta(physKey);
      if (meta.signedUrl) {
        cached = { url: meta.signedUrl, expiresAt: meta.signedUrlExpiresAt };
      }
      scope = meta.resolverScope;
    } catch (err) {
      // Recovered by resolving a fresh URL, at the cost of a round-trip to a
      // page client on every request for this key.
      log.warn("storage.read_failed", {
        reason: "sw-signed-url-sidecar",
        cacheKey: physKey,
        error: asError(err),
      });
    }
    metaLoaded = true;
  }

  async function persist(result: {
    url: string;
    expiresAt?: number;
  }): Promise<string> {
    cached = { url: result.url, expiresAt: result.expiresAt };
    await store.setMeta(physKey, {
      signedUrl: result.url,
      signedUrlExpiresAt: result.expiresAt,
    });
    return result.url;
  }

  function lastResort(): string | null {
    if (isSyntheticStreamUrl(cleanUrl)) return cached?.url ?? null;
    return cleanUrl;
  }

  return async (refresh = false): Promise<string | null> => {
    await loadMeta();
    if (!refresh && cached && !isSignedUrlExpired(cached.expiresAt)) {
      return cached.url;
    }

    // 1. SW per-key static map.
    const perCacheKey = config.resolveSignedUrlByCacheKey?.[cacheKey];
    if (perCacheKey) return persist(normalizeResolverResult(await perCacheKey(cacheKey)));

    // 2. item-scoped page resolver via client round-trip.
    if (scope === "item") {
      if (config.clientResolveFallback) {
        const r = await requestUrlFromClient(clientId, cacheKey, "item", log);
        if (r) return persist(r);
      }
      return lastResort();
    }

    // 3a. SW-side cache-level resolver.
    if (config.resolveSignedUrl) {
      return persist(normalizeResolverResult(await config.resolveSignedUrl(cacheKey)));
    }

    // 3b. cache-level resolver via client round-trip.
    if (config.clientResolveFallback) {
      const r = await requestUrlFromClient(clientId, cacheKey, "cache", log);
      if (r) return persist(r);
    }

    return lastResort();
  };
}

// SW→page client round-trip: ask the owning page to run its signed-URL resolver
// (the opt-in last-resort tier). Concurrent refreshes for the same key+scope
// share one in-flight request.
const inflightClientResolves = new Map<
  string,
  Promise<{ url: string; expiresAt?: number } | null>
>();

const RESOLVE_SIGNED_URL_MSG = "media-cache:resolve-signed-url";
const CLIENT_RESOLVE_TIMEOUT_MS = 5_000;

async function requestUrlFromClient(
  clientId: string,
  cacheKey: string,
  scope: "item" | "cache",
  log: Log,
): Promise<{ url: string; expiresAt?: number } | null> {
  const dedupKey = `${cacheKey}::${scope}`;
  const existing = inflightClientResolves.get(dedupKey);
  if (existing) return existing;

  const work = (async () => {
    const sw = self as unknown as ServiceWorkerGlobalScope;
    let client: Client | null = null;
    let lookupError: unknown;
    if (clientId) {
      try {
        client = (await sw.clients.get(clientId)) ?? null;
      } catch (err) {
        lookupError = err;
        client = null;
      }
    }
    if (!client) {
      // The originating client may be gone (navigation); fall back to any
      // controlled window that can answer.
      try {
        const all = await sw.clients.matchAll({ type: "window" });
        client = all[0] ?? null;
      } catch (err) {
        lookupError = err;
        client = null;
      }
    }
    if (!client) {
      // Without a page to ask, a signed URL cannot be minted and the range
      // cannot be filled - the request fails with nothing said otherwise.
      log.warn("bridge.call_failed", {
        method: "resolveSignedUrl",
        cacheKey: cacheKey,
        reason: "no-page-client",
        ...(lookupError === undefined ? {} : { error: asError(lookupError) }),
      });
      return null;
    }

    return new Promise<{ url: string; expiresAt?: number } | null>((resolve) => {
      const channel = new MessageChannel();
      let settled = false;
      const finish = (v: { url: string; expiresAt?: number } | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          channel.port1.close();
        } catch {
          /* already closed */
        }
        resolve(v);
      };
      const timer = setTimeout(() => {
        log.warn("bridge.call_failed", {
          method: "resolveSignedUrl",
          cacheKey: cacheKey,
          reason: "client-timeout",
          delayMs: CLIENT_RESOLVE_TIMEOUT_MS,
        });
        finish(null);
      }, CLIENT_RESOLVE_TIMEOUT_MS);
      channel.port1.onmessage = (ev: MessageEvent) => {
        const d = ev.data as { url?: string; expiresAt?: number } | undefined;
        finish(
          d && typeof d.url === "string"
            ? { url: d.url, expiresAt: typeof d.expiresAt === "number" ? d.expiresAt : undefined }
            : null,
        );
      };
      try {
        (client as Client).postMessage(
          { type: RESOLVE_SIGNED_URL_MSG, cacheKey, scope },
          [channel.port2],
        );
      } catch (err) {
        log.warn("bridge.call_failed", {
          method: "resolveSignedUrl",
          cacheKey: cacheKey,
          reason: "post-message-failed",
          error: asError(err),
        });
        finish(null);
      }
    });
  })();

  inflightClientResolves.set(dedupKey, work);
  try {
    return await work;
  } finally {
    inflightClientResolves.delete(dedupKey);
  }
}

/**
 * Read [fromBytes, toBytes) from the store, fetching and persisting any missing gaps
 * from the network first (serve-and-fill). Returns null on a network failure.
 */
async function fillAndRead(
  store: RangeStore,
  cacheKey: string,
  urlFor: FetchUrlResolver,
  fromBytes: number,
  toBytes: number,
  totalSize: number,
  log: Log,
): Promise<ArrayBuffer | null> {
  const clampedTo = Math.min(toBytes, totalSize);
  if (clampedTo <= fromBytes) return new ArrayBuffer(0);

  const missing = await store.getMissing(cacheKey, fromBytes, clampedTo);
  for (const gap of missing) {
    const ok = await fetchAndStoreRange(store, cacheKey, urlFor, gap.fromBytes, gap.toBytes, log);
    if (!ok) return null;
  }
  return store.readRange(cacheKey, fromBytes, clampedTo);
}

/**
 * Fetch a Range from the resolved URL, re-resolving once on a `401`/`403` (the
 * signed URL likely expired). Returns null on a network error or no URL.
 */
/**
 * A fetch attempt: the response if one arrived, plus the transport error and the
 * URL if one did not. The caller is the only place that knows which key and
 * range the attempt belonged to, so it does the reporting - this shape exists so
 * it has something to report.
 */
interface FetchAttempt {
  response: Response | null;
  error?: unknown;
  url?: string;
}

async function fetchRangeWithResolve(
  urlFor: FetchUrlResolver,
  headers: Record<string, string>,
  log: Log,
): Promise<FetchAttempt> {
  let url = await urlFor();
  if (!url) return { response: null };
  let attempt = await safeFetch(url, headers);
  if (attempt.response && (attempt.response.status === 401 || attempt.response.status === 403)) {
    log.warn("signed_url.expired", {
      reason: "sw-fetch-rejected",
      url,
      httpStatus: attempt.response.status,
    });
    url = await urlFor(true);
    if (!url) return attempt;
    attempt = await safeFetch(url, headers);
  }
  return attempt;
}

async function safeFetch(url: string, headers: Record<string, string>): Promise<FetchAttempt> {
  try {
    return { response: await fetch(url, { headers }), url };
  } catch (err) {
    return { response: null, error: err, url };
  }
}

/**
 * Fetch bytes [fromBytes, toBytes) from the network and write them into the store.
 *
 * The SW's own `fetch()` does not re-enter the fetch handler, so there is no
 * recursion. A single `bytes=` range is CORS-safelisted; reading the body
 * still requires the origin to be CORS-enabled (same constraint as before).
 */
async function fetchAndStoreRange(
  store: RangeStore,
  cacheKey: string,
  urlFor: FetchUrlResolver,
  fromBytes: number,
  toBytes: number,
  log: Log,
): Promise<boolean> {
  const range = { fromBytes, rangeLength: toBytes - fromBytes };
  const attempt = await fetchRangeWithResolve(
    urlFor,
    { Range: `bytes=${fromBytes}-${toBytes - 1}` },
    log,
  );
  const resp = attempt.response;

  // Each of these three returns leaves the worker with nothing to serve, which
  // the browser surfaces as a bare failed media request. All were silent.
  if (!resp) {
    log.error("download.failed", {
      cacheKey: cacheKey,
      reason: attempt.error === undefined ? "no-fetchable-url" : "network-error",
      ...(attempt.url === undefined ? {} : { url: attempt.url }),
      ...(attempt.error === undefined ? {} : { error: asError(attempt.error) }),
      ...range,
    });
    return false;
  }
  if (!resp.ok && resp.status !== 206) {
    log.error("download.failed", {
      cacheKey: cacheKey,
      url: resp.url,
      httpStatus: resp.status,
      reason: "unexpected-status",
      ...range,
    });
    return false;
  }

  const buf = await resp.arrayBuffer();
  if (buf.byteLength === 0) {
    log.error("download.failed", {
      cacheKey: cacheKey,
      url: resp.url,
      reason: "empty-body",
      ...range,
    });
    return false;
  }

  const ct = resp.headers.get("Content-Type");

  if (resp.status === 200) {
    // Server ignored the Range - body is the whole file from offset 0.
    await store.writeRange(cacheKey, 0, buf);
    await store.setMeta(cacheKey, {
      totalSize: buf.byteLength,
      contentType: ct ?? undefined,
    });
    return true;
  }

  let writeStart = fromBytes;
  const contentRange = resp.headers.get("Content-Range");
  const m = contentRange?.match(/bytes (\d+)-(\d+)\/(\d+|\*)/);
  if (m) {
    writeStart = parseInt(m[1], 10);
    if (m[3] !== "*") await store.setMeta(cacheKey, { totalSize: parseInt(m[3], 10) });
  }
  await store.writeRange(cacheKey, writeStart, buf);
  if (ct) await store.setMeta(cacheKey, { contentType: ct });
  return true;
}

/**
 * Answer a `network-only` stream's request from the network alone - no
 * manifest, no stored bytes, no fill. A URL-less src has no origin of its own,
 * so its signed URL is resolved the way a fill would resolve it, and kept for
 * this request only.
 */
async function fetchNetworkOnly(
  event: FetchEvent,
  config: SWRangeStorageConfig | undefined,
  cacheKey: string,
  request: {
    cleanUrl: string;
    cleanRequest: Request;
    resolverScope?: "item" | "cache";
    log: Log;
  },
): Promise<Response> {
  const { cleanUrl, cleanRequest, resolverScope, log } = request;
  if (!isSyntheticStreamUrl(cleanUrl)) return fetch(cleanRequest);

  let meta: RangeManifestMeta = { resolverScope };
  const requestMeta = {
    getMeta: async () => meta,
    setMeta: async (_cacheKey: string, next: RangeManifestMeta) => {
      meta = { ...meta, ...next };
    },
  };
  const urlFor: FetchUrlResolver = config
    ? makeFetchUrlResolver(requestMeta, cacheKey, cacheKey, cleanUrl, config, event.clientId, log)
    : async () => null;
  const range = event.request.headers.get("Range");
  const attempt = await fetchRangeWithResolve(urlFor, range ? { Range: range } : {}, log);
  if (attempt.response) return attempt.response;
  log.error("download.failed", {
    cacheKey: cacheKey,
    reason: attempt.error === undefined ? "no-fetchable-url" : "network-error",
    ...(attempt.url === undefined ? {} : { url: attempt.url }),
    ...(attempt.error === undefined ? {} : { error: asError(attempt.error) }),
  });
  return Response.error();
}

/** Discover the resource's total size via a `bytes=0-0` probe. */
async function discoverTotalSize(urlFor: FetchUrlResolver, log: Log): Promise<number | null> {
  const { response: resp } = await fetchRangeWithResolve(urlFor, { Range: "bytes=0-0" }, log);
  if (!resp) return null;
  const contentRange = resp.headers.get("Content-Range");
  const m = contentRange?.match(/\/(\d+)\s*$/);
  if (m) return parseInt(m[1], 10);
  if (resp.status === 200) {
    const cl = resp.headers.get("Content-Length");
    if (cl) return parseInt(cl, 10);
  }
  return null;
}

// ── Generic storage serving ─────────────────────────────────────────────

async function serveFromGenericStorage(
  storage: { read(cacheKey: string): Promise<ArrayBuffer | null>; readContentType?(cacheKey: string): Promise<string | null> },
  cacheKey: string,
): Promise<Response | null> {
  const data = await storage.read(cacheKey);
  if (!data) return null;
  const contentType = (storage.readContentType
    ? await storage.readContentType(cacheKey)
    : null) ?? DEFAULT_CONTENT_TYPE;
  return new Response(data, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(data.byteLength),
    },
  });
}

// ── Main handler factory ────────────────────────────────────────────────

/**
 * Create a `fetch` event handler for a Service Worker that serves responses
 * from the cache.
 *
 * Two serving paths, in priority order:
 *
 * - **Range serving** (`rangeStorage`): manifest-driven `206 Partial Content`
 *   over a `RangeStore` on any worker-visible adapter (OPFS, IndexedDB, Cache
 *   API, custom). Serves cached bytes and **fills** missing ranges from the
 *   network as the player seeks (serve-and-fill). Only keys registered by the
 *   main thread's `cache.stream()` are served; a bare `<video src>` that was
 *   never streamed passes through to the network uncached.
 * - **Blob serving** (`storage` / `cacheName`): images and small files served
 *   read-only via the generic adapter (`.read()`) or the native Cache API
 *   (`caches.match()`); writes/strategy stay on the main-thread `MediaCache`.
 *
 * On a miss the handler falls through to the network.
 *
 * ```ts
 * import { createMediaCacheSWHandler } from "media-cache/sw";
 * import { OPFSStorageAdapter } from "media-cache/web";
 *
 * const handler = createMediaCacheSWHandler({
 *   rangeStorage: {
 *     adapter: () => new OPFSStorageAdapter({ directoryName: "mc-video" }),
 *     resolveKey: (url) => new URL(url).pathname,
 *   },
 * });
 *
 * self.addEventListener("fetch", handler);
 * self.addEventListener("install", () => (self as any).skipWaiting());
 * self.addEventListener("activate", (e) =>
 *   (e as any).waitUntil((self as any).clients.claim()),
 * );
 * ```
 */
export function createMediaCacheSWHandler(
  config: SWHandlerConfig = {},
): (event: FetchEvent) => void {
  const {
    cacheName = DEFAULT_CACHE_NAME,
    storage,
    urlPatterns,
    excludePatterns,
    resolveKey = (url: string) => url,
    rangeStorage,
    instances,
  } = config;

  // The worker is its own JS context with its own console, so it configures
  // logging separately from the page's cache instance. `plugin` marks the
  // records as coming from the worker side, where they are otherwise easy to
  // mistake for the page's.
  const log = createLog({
    ...(config.logger === undefined ? {} : { sink: config.logger }),
    ...(config.logLevel === undefined ? {} : { level: config.logLevel }),
    defaults: { plugin: "service-worker" },
  });

  const defaultResolved: ResolvedInstanceConfig = {
    cacheName,
    storage,
    resolveKey,
    rangeStorage,
  };

  function resolveInstance(
    instanceName: string | null,
  ): ResolvedInstanceConfig {
    if (instanceName && instances?.[instanceName]) {
      const inst = instances[instanceName];
      return {
        cacheName: inst.cacheName,
        storage: inst.storage,
        resolveKey: inst.resolveKey ?? resolveKey,
        rangeStorage: inst.rangeStorage,
      };
    }
    return defaultResolved;
  }

  const sw = self as unknown as ServiceWorkerGlobalScope;
  sw.addEventListener("message", ((evt: ExtendableMessageEvent) => {
    if (evt.data?.type === "media-cache:claim") {
      sw.clients.claim();
    }
  }) as EventListener);

  return (event: FetchEvent) => {
    if (event.request.method !== "GET") return;

    // Internal MediaCache fetches (strategy revalidation, network-first, etc.)
    // must reach the origin - strip the marker header, skip the browser HTTP
    // cache (cache:'no-store'), and forward a clean request. The response
    // still carries the original Cache-Control/ETag headers so the library
    // can compute TTL from them.
    if (event.request.headers.get("X-MediaCache-Bypass")) {
      const headers = new Headers(event.request.headers);
      headers.delete("X-MediaCache-Bypass");
      event.respondWith(
        fetch(new Request(event.request, { headers, cache: "no-store" })),
      );
      return;
    }

    // MSE sessions manage their own caching - let them through to the network
    if (event.request.headers.get("X-MediaCache-MSE")) return;

    // Multi-instance routing: extract __mc / __mck tags, strip them from the
    // URL, and resolve the per-instance config. Requests without __mc fall back
    // to the top-level (single-instance) config. A `__mck` custom cache key (set
    // by cache.stream() for custom keys / URL-less signed streams) overrides the
    // instance's resolveKey.
    const { instanceName, cacheKey: tagCacheKey, cleanUrl, networkOnly } = parseInstanceTag(
      event.request.url,
    );
    const inst = resolveInstance(instanceName);

    // Build a clean request (without __mc QS) for network fallback
    const cleanRequest = cleanUrl !== event.request.url
      ? new Request(cleanUrl, event.request)
      : event.request;

    if (networkOnly) {
      event.respondWith(
        fetchNetworkOnly(event, inst.rangeStorage, tagCacheKey ?? inst.resolveKey(cleanUrl), {
          cleanUrl,
          cleanRequest,
          resolverScope: networkOnly.resolverScope,
          log,
        }),
      );
      return;
    }

    // Deny-list: if the URL matches an exclude pattern, let it through to the network
    if (excludePatterns && excludePatterns.length > 0 && matchesPatterns(cleanUrl, excludePatterns)) return;

    // A `__mck`-tagged request is an explicit stream key from the page, so it's
    // always inspected for a manifest (no need to list the synthetic
    // `/__mc-stream` path in urlPatterns).
    const rangeEligible =
      !!inst.rangeStorage &&
      (!!tagCacheKey || matchesPatterns(cleanUrl, inst.rangeStorage.urlPatterns));

    // Routing filter for the generic/Cache-API path. When __mc / __mck was
    // present we already resolved the instance/key - skip urlPatterns. When
    // absent, apply urlPatterns. Range-eligible requests are always handled (the
    // range serving falls back to this same generic/cache/network logic on a miss).
    const genericEligible =
      !!instanceName || !!tagCacheKey || matchesPatterns(cleanUrl, urlPatterns);

    if (!rangeEligible && !genericEligible) return;

    // A `__mck` tag wins over resolveKey - the page routes by its own cache key.
    const cacheKey = tagCacheKey ?? inst.resolveKey(cleanUrl);
    const rangeStorage = inst.rangeStorage;

    event.respondWith(
      (async (): Promise<Response> => {
        // Path 1: manifest-driven Range serving (serve-and-fill). Returns null
        // when the key has no streaming manifest - fall through, never auto-cache.
        if (rangeEligible && rangeStorage) {
          const ranged = await serveRangeIfManifest(event, rangeStorage, cacheKey, cleanUrl, log);
          if (ranged) return ranged;
        }

        // Path 2: generic storage / Cache API serving (images, small files).
        if (inst.storage) {
          const response = await serveFromGenericStorage(inst.storage, cacheKey);
          return response ?? fetch(cleanRequest);
        }
        const cacheStore = await caches.open(inst.cacheName);
        const cached = await cacheStore.match(cacheKeyToUrl(cacheKey));
        return cached ?? fetch(cleanRequest);
      })(),
    );
  };
}
