/**
 * Shared member-store plumbing for the player adapters (hls.js loader, dash.js
 * interceptor, Shaka filter). Each video becomes **one composite entry** keyed
 * by its master-manifest URL; every manifest / playlist / segment / key request
 * is a **member** under it - the same parent key and member-id scheme the warm
 * path (`cache.get(manifestUrl, { variant/range })`) uses, so a warmed section
 * is replayable and a played section is available offline (design §4n).
 *
 * Member-id scheme (must match the warm path):
 * - the **master** manifest → `"manifest"` (the first manifest URL seen);
 * - everything else → its **raw request URL** (media playlists, segments, keys),
 *   with a `#start-end` suffix for `EXT-X-BYTERANGE` / SegmentBase sub-ranges.
 *
 * Only the **parent key** is normalised (so it matches `resolveCacheKey` for the
 * same manifest URL); member ids stay raw because the player requests the exact
 * URLs the manifest lists.
 */

import type {
  ByteRange,
  CompositeEntry,
  CompositeOptions,
  Fetcher,
  SignedUrlResolver,
  StrategyOption,
} from "../types.js";
import {
  resolveStrategyThrough,
  streamingBehaviourOfOption,
  streamingFlags,
  type StreamingFlags,
} from "../strategy.js";
import { normalizeUrl } from "../cache-key.js";
import { asError } from "../errors.js";
import { logOf, type Log } from "../logging/index.js";
import { fetchRange, RangeHttpError } from "../range-fetch.js";
import { normalizeResolverResult, isSignedUrlExpired } from "../signed-url.js";
import type { MediaCache } from "../media-cache.js";

/** What a cached request is - drives per-class TTL. */
export type MemberKind = "manifest" | "segment" | "key";

/** A persisted signed URL + its (optional) expiry, keyed by the stable URL. */
interface SignedUrlRecord {
  url: string;
  expiresAt?: number;
}

/** Index-storage suffix for a video's signed-URL sidecar (alongside the index). */
const SIGNED_URLS_SUFFIX = ":signed-urls";

/** A byte sub-range of a single backing file (`EXT-X-BYTERANGE` / SegmentBase). */
export interface MemberByteRange {
  fromBytes: number;
  /** Exclusive end; `undefined` for an open-ended `bytes=fromBytes-` request. */
  toBytes?: number;
}

export interface VideoMemberStoreConfig {
  cache: MediaCache;
  /** Manifest format for this stream (stored on the parent entry). */
  format?: "hls" | "dash";
  /**
   * Full per-video options - base request options (`strategy`, `headers`,
   * `credentials`, `tags`, `version`, `priority`, `pinned`, `retry`,
   * `includeQueryString`, …) plus composite knobs (`manifestTtl` / `segmentTtl`
   * / `keyTtl`, `videoEvictionMode`, `chunkSizeBytes`, …). Forwarded verbatim to
   * `cache.composite`, which inherits cache-level config and treats these as
   * per-item overrides.
   */
  options?: CompositeOptions;
  /**
   * Called after a member lands, with a getter for the parent's byte coverage.
   *
   * A getter rather than the coverage itself because reading it is the
   * variable-cost part - it grows with segment count - and the consumer gates
   * on whether anyone is actually listening for progress. This is the adaptive
   * analogue of the progressive path's `onRangeWritten`, and of the native
   * core's composite-coverage hook: hls.js and dash.js own their MSE buffers,
   * but the *cache* still sees every segment go by, which is what a buffer bar
   * over cached bytes needs.
   */
  onMemberWritten?: (coverage: () => Promise<ByteRange[]>) => void;
}

/**
 * Per-video member store. Construct one per adapter instance (one video); it
 * captures the parent key from the first manifest request and serves/writes
 * every other request as a member under it.
 */
export class VideoMemberStore {
  private readonly cache: MediaCache;
  private readonly fetcher: Fetcher;
  private readonly options: CompositeOptions;
  private readonly format?: "hls" | "dash";
  private readonly includeQuery: boolean;
  private readonly strategy: StrategyOption | undefined;
  private readonly onMemberWritten?: (
    coverage: () => Promise<ByteRange[]>,
  ) => void;
  private readonly manifestTtl?: number;
  private readonly segmentTtl?: number;
  private readonly keyTtl?: number;
  /** Item-level resolver (per-video options) → cache-level config fallback. */
  private readonly resolveSignedUrl?: SignedUrlResolver;
  /**
   * Resolved signed URLs keyed by their stable URL, reused until they near
   * expiry (same 30s buffer as the standard get() path). Lazily hydrated from -
   * and written through to - the storage adapter under
   * `${parentCacheKey}:signed-urls`, so non-expired signatures survive an app
   * restart (mirrors how the index entry persists `url` / `signedUrlExpiresAt`
   * on the standard get() path). `null` until first hydrated.
   */
  private signedUrls: Map<string, SignedUrlRecord> | null = null;
  private signedUrlsLoading: Promise<Map<string, SignedUrlRecord>> | null = null;

  private masterManifestUrl: string | null = null;
  private _parentCacheKey: string | null = null;
  private entry: CompositeEntry | null = null;

  private readonly log: Log;

  constructor(config: VideoMemberStoreConfig) {
    this.cache = config.cache;
    this.log = logOf(config.cache).child({ plugin: "member-store" });
    this.fetcher = config.cache._fetcher;
    this.format = config.format;
    this.options = { ...(config.options ?? {}) };
    this.includeQuery = this.options.includeQueryString ?? true;
    this.strategy = resolveStrategyThrough(this.cache, this.options.strategy);
    // Per-class TTLs accept either the flat `cache.composite` shape or the
    // nested `composite: { … }` get()-sugar shape.
    this.manifestTtl = this.options.manifestTtl ?? this.options.composite?.manifestTtl;
    this.segmentTtl = this.options.segmentTtl ?? this.options.composite?.segmentTtl;
    this.keyTtl = this.options.keyTtl ?? this.options.composite?.keyTtl;
    // Signed URLs follow the same call > cache-config precedence as get()/stream().
    this.resolveSignedUrl =
      this.options.resolveSignedUrl ?? this.cache._config.resolveSignedUrl;
    this.onMemberWritten = config.onMemberWritten;
  }

  /** Read per call: a strategy's `streaming` may be a getter over runtime state. */
  private get flags(): StreamingFlags {
    return streamingFlags(streamingBehaviourOfOption(this.strategy));
  }

  get shouldReadCache(): boolean {
    return this.flags.readCache;
  }

  get shouldWriteCache(): boolean {
    return this.flags.writeCache;
  }

  get parentCacheKey(): string | null {
    return this._parentCacheKey;
  }

  /**
   * Note a request so the video's parent key can be established. The first
   * manifest seen becomes the **master** (its bytes map to the `"manifest"`
   * member id, shared with the warm path). The parent **key** is taken from the
   * first request of any kind - so a lone playlist/segment/key load (no master)
   * still caches under a single entry rather than not at all.
   */
  note(url: string, isManifest: boolean): void {
    if (isManifest && !this.masterManifestUrl) this.masterManifestUrl = url;
    if (!this._parentCacheKey) {
      // Explicit cacheKey wins as the composite parent identity, so distinct
      // manifest/segment URLs can share one video entry; otherwise derive it
      // from the first URL (legacy). URLs are still used for fetches + member
      // ids either way. Mirrors the native `VideoMemberStoreConfig.cacheKey`.
      this._parentCacheKey =
        this.options.cacheKey || normalizeUrl(url, this.includeQuery);
    }
  }

  /** Member id for a request URL (+ optional byte range). Master → `"manifest"`. */
  memberId(url: string, range?: MemberByteRange): string {
    const base = url === this.masterManifestUrl ? "manifest" : url;
    if (!range) return base;
    return `${base}#${range.fromBytes}-${range.toBytes ?? ""}`;
  }

  private composite(): CompositeEntry | null {
    if (!this._parentCacheKey) return null;
    if (!this.entry) {
      // Forward the full per-video option set verbatim; `cache.composite`
      // inherits cache-level config and applies these as per-item overrides.
      // `format` is pinned by the adapter so it always reflects the stream type.
      this.entry = this.cache.composite(this._parentCacheKey, {
        ...this.options,
        ...(this.format ? { format: this.format } : {}),
      });
    }
    return this.entry;
  }

  private ttlFor(kind: MemberKind): number | undefined {
    return kind === "manifest"
      ? this.manifestTtl
      : kind === "key"
        ? this.keyTtl
        : this.segmentTtl;
  }

  /** Cache read honouring strategy (no-op for network-first/only). */
  async read(
    url: string,
    range?: MemberByteRange,
  ): Promise<ArrayBuffer | null> {
    if (!this.shouldReadCache) return null;
    return this.readRaw(url, range);
  }

  /** Cache read ignoring strategy gating (used for network-first fallback). */
  async readRaw(
    url: string,
    range?: MemberByteRange,
  ): Promise<ArrayBuffer | null> {
    const entry = this.composite();
    if (!entry) return null;
    const id = this.memberId(url, range);
    const members = entry.members();
    if (await members.has(id)) return members.read(id);
    return null;
  }

  /** Persist a member (no-op for cache-only and network-only). */
  async write(
    url: string,
    data: ArrayBuffer,
    kind: MemberKind,
    range?: MemberByteRange,
  ): Promise<void> {
    if (!this.shouldWriteCache) return;
    const entry = this.composite();
    if (!entry) return;
    const ttl = this.ttlFor(kind);
    await entry
      .members()
      .write(this.memberId(url, range), data, ttl != null ? { ttl } : undefined);
    // After the write, so coverage already includes this member and a consumer
    // reading it sees the bytes it was told about.
    this.onMemberWritten?.(() => entry.ranges());
  }

  /**
   * Read-or-fetch a member, used by the hls.js loader which owns the round-trip.
   * Honours strategy: cache-first serves a present member; cache-only throws on a
   * miss; network-first/only fetch first (network-first falls back to cache on a
   * network error). Fetched bytes are written back as a member.
   */
  async fetchThrough(
    url: string,
    kind: MemberKind,
    opts: {
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      signal?: AbortSignal;
      range?: MemberByteRange;
    } = {},
  ): Promise<ArrayBuffer> {
    const flags = this.flags;
    if (flags.readCache) {
      const cached = await this.readRaw(url, opts.range);
      if (cached) return cached;
      if (!flags.network) {
        throw new Error(`cache-only: "${url}" not cached`);
      }
    }

    try {
      const data = await this.networkFetch(url, opts);
      await this.write(url, data, kind, opts.range);
      return data;
    } catch (err) {
      if (flags.fallbackToCacheOnError) {
        const fallback = await this.readRaw(url, opts.range);
        if (fallback) {
          // The caller receives bytes and cannot tell they are the cached ones,
          // so this is the only sign the network leg failed.
          this.log.warn("video.member_failed", {
            memberId: this.memberId(url, opts.range),
            url,
            reason: "network-first-fell-back-to-cache",
            error: asError(err),
          });
          return fallback;
        }
      }
      throw err;
    }
  }

  private async networkFetch(
    url: string,
    opts: {
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      signal?: AbortSignal;
      range?: MemberByteRange;
    },
  ): Promise<ArrayBuffer> {
    try {
      return await this.fetchOnce(url, opts, false);
    } catch (err) {
      // A 401/403 on a signed request usually means the signature expired
      // mid-playback (common on long videos): re-resolve once and retry -
      // mirrors the standard get() path in strategies.ts.
      if (this.resolveSignedUrl && isAuthError(err)) {
        this.log.warn("signed_url.expired", { reason: "member-fetch-rejected", url });
        this.invalidateSignedUrl(url);
        return this.fetchOnce(url, opts, true);
      }
      throw err;
    }
  }

  private async fetchOnce(
    url: string,
    opts: {
      headers?: Record<string, string>;
      credentials?: RequestCredentials;
      signal?: AbortSignal;
      range?: MemberByteRange;
    },
    forceRefresh: boolean,
  ): Promise<ArrayBuffer> {
    // The member id / parent key stay the stable (unsigned) URL; only the
    // network fetch URL is signed, so cache identity survives re-signing.
    const fetchUrl = await this.signUrl(url, forceRefresh);
    const { range } = opts;
    if (range && range.toBytes !== undefined) {
      const r = await fetchRange(fetchUrl, range.fromBytes, range.toBytes, this.fetcher, {
        headers: opts.headers,
        credentials: opts.credentials,
        signal: opts.signal,
      });
      return r.data;
    }
    const headers: Record<string, string> = { ...opts.headers };
    if (range) headers.Range = `bytes=${range.fromBytes}-`;
    const resp = await this.fetcher(fetchUrl, {
      headers,
      credentials: opts.credentials,
      signal: opts.signal,
    });
    if (!resp.ok) {
      // Surface auth failures as a typed error so the retry path detects them.
      if (resp.status === 401 || resp.status === 403) {
        throw new RangeHttpError(resp.status, url);
      }
      throw new Error(`Failed to fetch "${url}" - HTTP ${resp.status}`);
    }
    return resp.arrayBuffer();
  }

  /**
   * Mint the network fetch URL via the resolver (item → cache config), if any.
   * Resolved URLs are cached by their stable URL and reused until they near
   * expiry (same 30s buffer as the standard get() path); pass `forceRefresh` to
   * bypass that cache after an auth failure. Returns `url` unchanged when no
   * resolver is configured. Exposed so adapters where the *player* owns the
   * round-trip (dash.js, Shaka) can sign the outgoing URL on a cache miss while
   * caching under the stable id.
   */
  async signUrl(url: string, forceRefresh = false): Promise<string> {
    const resolver = this.resolveSignedUrl;
    if (!resolver) return url;
    const map = await this.loadSignedUrls();
    const cached = map.get(url);
    if (!forceRefresh && cached && !isSignedUrlExpired(cached.expiresAt)) {
      return cached.url;
    }
    const resolved = normalizeResolverResult(await resolver(url));
    const signed = resolved.url || url;
    map.set(url, { url: signed, expiresAt: resolved.expiresAt });
    await this.persistSignedUrls();
    return signed;
  }

  /**
   * Drop any cached signed URL for `url` so the next {@link signUrl} re-resolves.
   * Used by the dash.js / Shaka adapters when the player surfaces a 401/403 for
   * a player-driven fetch (the cache can't retry that round-trip itself).
   */
  invalidateSignedUrl(url: string): void {
    if (this.signedUrls?.delete(url)) void this.persistSignedUrls();
  }

  /** Hydrate the signed-URL map from index storage once (per parent key). */
  private loadSignedUrls(): Promise<Map<string, SignedUrlRecord>> {
    if (this.signedUrls) return Promise.resolve(this.signedUrls);
    // Not hydratable until a parent key exists - hand back a transient map so
    // signing still works; it gets persisted once the parent key is known.
    if (!this._parentCacheKey) return Promise.resolve(new Map());
    if (!this.signedUrlsLoading) {
      const parentCacheKey = this._parentCacheKey;
      this.signedUrlsLoading = (async () => {
        const map = new Map<string, SignedUrlRecord>();
        try {
          const json = await this.cache._indexStorage.getBlob(
            `${parentCacheKey}${SIGNED_URLS_SUFFIX}`,
          );
          if (json) {
            const parsed = JSON.parse(json) as Record<string, SignedUrlRecord>;
            for (const [k, v] of Object.entries(parsed)) map.set(k, v);
          }
        } catch (err) {
          // Starting fresh costs one re-resolve per member: recoverable, but it
          // explains a burst of resolver calls after a reload.
          this.log.warn("storage.corrupt", {
            cacheKey: parentCacheKey,
            reason: "signed-url-sidecar-unreadable",
            error: asError(err),
            message: "signed URLs will be resolved again from scratch",
          });
        }
        this.signedUrls = map;
        return map;
      })();
    }
    return this.signedUrlsLoading;
  }

  /** Write the signed-URL map through to index storage (same place as the index). */
  private async persistSignedUrls(): Promise<void> {
    if (!this._parentCacheKey || !this.signedUrls) return;
    const obj: Record<string, SignedUrlRecord> = {};
    for (const [k, v] of this.signedUrls) obj[k] = v;
    await this.cache._indexStorage.setBlob(
      `${this._parentCacheKey}${SIGNED_URLS_SUFFIX}`,
      JSON.stringify(obj),
    );
  }
}

/** A 401/403 - a signed URL the origin rejected (signature likely expired). */
function isAuthError(err: unknown): boolean {
  return (
    err instanceof RangeHttpError && (err.status === 401 || err.status === 403)
  );
}
