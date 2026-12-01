import { NativeModules, NativeEventEmitter, TurboModuleRegistry } from 'react-native';
import {
  readCachedBytes,
  readRangeBytes,
  compositeReadBytes,
  compositeWriteBytes,
  tryInstallJSI,
  base64ToArrayBuffer,
  readHeldBytes,
  holdBodyWhileReachable,
  type BridgeReader,
} from './jsi-bridge';
import type {
  CachedMedia,
  CachedMediaWire,
  HeldBodyReply,
  CacheStats,
  CacheEntry,
  CacheMetrics,
  SyncResult,
  InvalidationMode,
  RevalidateResult,
  CacheEvent,
  GetOptions,
  PutOptions,
  PutData,
  PrefetchItem,
  CacheStrategy,
  EvictionPolicyOption,
  StrategyOption,
  DownloadPriority,
  EventType,
  NativeMediaCacheConfig,
  NativeCreateConfig,
  VideoSource,
  MediaCacheNativeModule,
  ByteRange,
  SecondsRange,
  CompositeCache,
  CompositeMemberInfo,
  MemberKind,
  VideoMemberStore,
  VideoMemberStoreConfig,
  WarmVideoSectionOptions,
  WarmVideoSectionResult,
  StreamHandle,
  StreamingSessionInfo,
  StreamingSessionOptions,
  SignedUrlResolver,
  VideoShape,
  FailureRecord,
} from './types';
import { isPutFilePath } from './types';
import type { MediaCache } from './backend-contract';
import { Handle, createHandle, makeThrottled } from './Handle';
import type { SubscribeOptions } from './Handle';
import { asError, createLog, type Log, type LogContext } from './logging';
import { LogEvent, type EmittableLevel } from './log-vocabulary';

/**
 * Parse the public `bitrate` string into the wire pair the native
 * `warmVideoSection` expects: `variantPreference` (0 highest / 1 lowest /
 * 2 bitrate-cap) + `maxBitrate` (bits/sec ceiling, ignored unless preference 2).
 * Mirrors the JS-core `parseBitrate` and the native `BitrateOption.parse`:
 * unset / `''` / `'highest'` / `'auto'` → highest; `'lowest'`; plain digits or a
 * `k`/`M`/`G` suffix → cap; unparseable → highest.
 */
function mapBitrate(bitrate: string | undefined): {
  variantPreference: number;
  maxBitrate: number;
} {
  if (bitrate == null) return { variantPreference: 0, maxBitrate: -1 };
  const s = bitrate.trim().toLowerCase();
  if (s === '' || s === 'highest' || s === 'auto') {
    return { variantPreference: 0, maxBitrate: -1 };
  }
  if (s === 'lowest') return { variantPreference: 1, maxBitrate: -1 };
  const m = /^(\d+(?:\.\d+)?)\s*([kmg])?$/.exec(s);
  if (m) {
    let n = parseFloat(m[1]);
    const suffix = m[2];
    if (suffix === 'k') n *= 1_000;
    else if (suffix === 'm') n *= 1_000_000;
    else if (suffix === 'g') n *= 1_000_000_000;
    if (Number.isFinite(n) && n > 0) {
      return { variantPreference: 2, maxBitrate: Math.floor(n) };
    }
  }
  return { variantPreference: 0, maxBitrate: -1 };
}

/**
 * Merge a prefetch batch's `shared` options with one item's `options`: shallow,
 * item-wins per field - except `tags`, which are UNIONED (deduped) so a shared
 * batch tag survives alongside per-item tags. `priority` defaults to `'low'`
 * when neither layer set it. Mirrors the JS-core / C++ / Swift / Kotlin merge
 * so every platform warms with identical semantics.
 */
export function mergePrefetchOptions(
  shared: GetOptions,
  item: GetOptions = {},
): GetOptions {
  const merged: GetOptions = { ...shared, ...item };
  if (shared.tags || item.tags) {
    merged.tags = Array.from(
      new Set([...(shared.tags ?? []), ...(item.tags ?? [])]),
    );
  }
  if (shared.timeouts || item.timeouts) {
    merged.timeouts = { ...shared.timeouts, ...item.timeouts };
  }
  merged.priority = merged.priority ?? 'low';
  return merged;
}

export { Handle } from './Handle';
export type { HandleState, HandleStatus, SubscribeOptions } from './Handle';

/**
 * Wraps a slim wire-format {@link CachedMediaWire} returned by the native
 * bridge into a public {@link CachedMedia} with `data()`, `text()`, and
 * `json()` body-reader methods.
 *
 * Body reads walk the three-tier dispatch chain in `readCachedBytes()`
 * (jsi-bridge.ts):
 *   1. JSI host fn - zero-copy on Hermes (both arches) and new arch + JSC.
 *   2. Native bridge `nm.readBytes(instanceId, cacheKey)` - base64 fallback that
 *      always works on RN regardless of engine/arch.
 *   3. `fetch(src)` - last resort for non-RN environments (web/Capacitor).
 *
 * The first call to any body method opportunistically triggers
 * `installJSI()`; subsequent calls reuse the cached install state.
 *
 * @param wire          Slim native bridge payload (`{ src, cacheKey, fromCache, sizeBytes }`).
 * @param bridgeReader  Bound base64 reader for the current cache instance.
 *                      Required on RN; omit for unit tests / web mocks.
 */
export function attachBodyMethods(
  wire: CachedMediaWire,
  bridgeReader?: BridgeReader,
  readBody?: () => Promise<ArrayBuffer>,
): CachedMedia {
  const ensureInstalled = (): void => {
    if (_cachedNm) tryInstallJSI(_cachedNm);
  };
  const readBytes = async (): Promise<ArrayBuffer> => {
    ensureInstalled();
    return readBody ? readBody() : readCachedBytes(wire.src, wire.cacheKey, bridgeReader);
  };
  return {
    // The public `src` is a URI; `readBytes` above keeps the raw path.
    src: toFileUri(wire.src),
    fromCache: wire.fromCache,
    sizeBytes: wire.sizeBytes,
    cacheKey: wire.cacheKey,
    async data(): Promise<ArrayBuffer> {
      return readBytes();
    },
    async text(): Promise<string> {
      const buf = await readBytes();
      // TextDecoder is available on Hermes + JSC + web. Falls through to
      // a Response wrapper if absent (e.g. exotic JS engine).
      if (typeof TextDecoder !== 'undefined') {
        return new TextDecoder('utf-8').decode(buf);
      }
      return new Response(buf).text();
    },
    async json<T = unknown>(): Promise<T> {
      const buf = await readBytes();
      const txt =
        typeof TextDecoder !== 'undefined'
          ? new TextDecoder('utf-8').decode(buf)
          : await new Response(buf).text();
      return JSON.parse(txt) as T;
    },
  };
}

type WireDescriptor = { type: string; [field: string]: number | string | boolean };

/**
 * `{ type, ...fields }` for the bridge, from an object's own scalar fields, so
 * a descriptor literal and a descriptor class serialise alike; a field left
 * `undefined` is omitted. `what` and `field` name the thing in errors.
 */
function wireDescriptor(value: { type: string }, what: string, field: string): WireDescriptor {
  if (typeof value?.type !== 'string' || value.type === '') {
    throw new TypeError(`MediaCache: a ${what} object needs a non-empty \`type\``);
  }
  const descriptor: WireDescriptor = { type: value.type };
  for (const [cacheKey, fieldValue] of Object.entries(value)) {
    if (cacheKey === 'type' || fieldValue === undefined) continue;
    if (typeof fieldValue !== 'number' && typeof fieldValue !== 'string' && typeof fieldValue !== 'boolean') {
      throw new TypeError(
        `MediaCache: ${what} "${value.type}" ${field} "${cacheKey}" must be a number, string or boolean`,
      );
    }
    descriptor[cacheKey] = fieldValue;
  }
  return descriptor;
}

/** `{ type, ...options }` for the bridge. */
export function strategyDescriptor(option: StrategyOption): WireDescriptor {
  if (typeof option === 'string') return { type: option };
  return wireDescriptor(option, 'strategy', 'option');
}

/** A type as is, else `{ type, ...params }` - a class instance as its own fields. */
export function evictionPolicyToWire(option: EvictionPolicyOption): string | WireDescriptor {
  if (typeof option === 'string') return option;
  return wireDescriptor(option, 'eviction policy', 'param');
}

/** The type alone when the option carries no options, else its {@link strategyDescriptor}. */
export function strategyToWire(option: StrategyOption): string | WireDescriptor {
  const descriptor = strategyDescriptor(option);
  return Object.keys(descriptor).length === 1 ? descriptor.type : descriptor;
}

function strategyTypeOf(option: StrategyOption): CacheStrategy {
  return typeof option === 'string' ? option : option.type;
}

/**
 * Maps {@link DownloadPriority} string names to the integer values used by the
 * C++ engine's `DownloadPriority` enum (see
 * `libmediacache/include/mediacache/download_manager.h`):
 * `High = 0`, `Normal = 1`, `Low = 2`, `Background = 3`. The native priority
 * queue (`std::priority_queue<QueueEntry, std::vector<QueueEntry>, std::greater<>>`)
 * pops the smallest int first, so `high` requests preempt `normal` ones, etc.
 * Sent via {@link nativeOpts.priority} only when the caller specified it -
 * `undefined` falls through to the C++ default `Normal`. Added in Bucket B5
 * (April 2026) to close the field-set parity gap on the RN binding.
 */
const PRIORITY_MAP: Record<DownloadPriority, number> = {
  high: 0,
  normal: 1,
  low: 2,
  background: 3,
};

/**
 * Maps {@link MemberKind} names to the integer values used by the native
 * `mediacache::MemberKind` enum (`Manifest = 0`, `Segment = 1`, `Key = 2`).
 * Drives per-class TTL selection on {@link VideoMemberStore}. Do NOT renumber.
 */
const MEMBER_KIND_MAP: Record<MemberKind, number> = {
  manifest: 0,
  segment: 1,
  key: 2,
};

/**
 * Maps {@link EventType} string names to the integer values used by the
 * native bridge. Exported for parity testing against the C++ canonical
 * enum at `libmediacache/include/mediacache/event_emitter.h` - see
 * `__tests__/event-type-parity.test.ts`. Do NOT renumber.
 */
export const EVENT_TYPE_MAP: Record<EventType, number> = {
  mediaRequested: 0,
  downloadStarted: 1,
  downloadProgress: 2,
  downloadCompleted: 3,
  downloadFailed: 4,
  downloadCancelled: 5,
  cacheHit: 6,
  cacheMiss: 7,
  cacheStored: 8,
  cacheEvicted: 9,
  cacheExpired: 10,
  cacheInvalidated: 11,
  cacheCleared: 12,
  cacheSyncOrphaned: 13,
  cacheSyncCompleted: 14,
  error: 15,
  entryRevalidated: 16,
  // 17 (`cacheProgress`) is deliberately absent - see the note on the parity
  // test. These three are not: they are low-frequency by design and have no
  // component surface to be delivered on instead.
  fetchSuppressed: 18,
  failureRemembered: 19,
  failureCleared: 20,
};

/** The name {@link NativeMediaCache.registerRangeDataSource} registers under unless given another. */
const RANGE_DATA_SOURCE_NAME = 'mediacache';

/**
 * C ABI `ProgressKind` values (`0` = downloadProgress, `1` = cacheProgress) -
 * see `mc_set_progress_cadence`. Both are honoured by the native core; the
 * cacheProgress kind is reserved for the streaming/video path, which owns
 * `cacheProgress` delivery on RN.
 */
const PROGRESS_KIND_DOWNLOAD = 0;

/**
 * Subscribable (`cache.on`/`handle.on`) event types whose native producer
 * cadence can be retuned by subscriptions (design §10.9), mapped to the C ABI
 * `ProgressKind`. Only `downloadProgress` qualifies on the RN event bus:
 * `cacheProgress` is deliberately NOT a `cache.on` event here (it's delivered
 * via `<StreamingVideo>` / the video handle - see `event-type-parity.test.ts`),
 * so it retunes through the streaming path rather than this map. Every other
 * event type keeps JS-side throttling only.
 */
const EVENT_TO_PROGRESS_KIND: Partial<Record<EventType, number>> = {
  downloadProgress: PROGRESS_KIND_DOWNLOAD,
};

function minOf(arr: number[]): number {
  let m = Infinity;
  for (const v of arr) if (v < m) m = v;
  return m;
}

/**
 * JS-owned ref-count + min aggregator that retunes the native producer cadence
 * (design §10.6). Subscriptions register their requested `everyMs` per
 * `(kind, cacheKey)` (or globally with `cacheKey === null`); this collapses them to a
 * single resolved interval per key - the finest (min) across that key's
 * subscribers and the global floor - and pushes only the *diffs* across the
 * bridge, so a burst of subscribe/unsubscribe churns at most one native call
 * per key whose resolved value actually moved. The native side stays dumb: it
 * stores the pushed value and feeds it to the coalescer.
 */
export class NativeProgressCadence {
  // kind → global everyMs multiset
  private global = new Map<number, number[]>();
  // kind → key → everyMs multiset
  private perCacheKey = new Map<number, Map<string, number[]>>();
  // kind → (key|"*") → last value pushed to native (diff suppression)
  private lastPushed = new Map<number, Map<string, number>>();

  constructor(
    private readonly push: (kind: number, cacheKey: string, intervalMs: number) => void,
    private readonly clear: (kind: number, cacheKey: string) => void,
  ) {}

  register(kind: number, cacheKey: string | null, everyMs: number | undefined): () => void {
    if (!everyMs || everyMs <= 0) return () => {};
    const arr =
      cacheKey === null ? this._globalBucket(kind) : this._perCacheKeyBucket(kind, cacheKey);
    arr.push(everyMs);
    this._recompute(kind);
    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      const i = arr.indexOf(everyMs);
      if (i >= 0) arr.splice(i, 1);
      if (cacheKey !== null && arr.length === 0) this.perCacheKey.get(kind)?.delete(cacheKey);
      this._recompute(kind);
    };
  }

  private _globalBucket(kind: number): number[] {
    let a = this.global.get(kind);
    if (!a) {
      a = [];
      this.global.set(kind, a);
    }
    return a;
  }

  private _perCacheKeyBucket(kind: number, cacheKey: string): number[] {
    let byCacheKey = this.perCacheKey.get(kind);
    if (!byCacheKey) {
      byCacheKey = new Map();
      this.perCacheKey.set(kind, byCacheKey);
    }
    let a = byCacheKey.get(cacheKey);
    if (!a) {
      a = [];
      byCacheKey.set(cacheKey, a);
    }
    return a;
  }

  /**
   * Recompute the desired per-key resolved intervals for `kind` and push only
   * the diffs. A per-key interval is the min of that key's own subscribers and
   * the global floor; the `"*"` entry carries the global floor alone (native
   * uses it for any key without a per-key override).
   */
  private _recompute(kind: number): void {
    const globalMin = minOf(this.global.get(kind) ?? []);
    const desired = new Map<string, number>();
    if (Number.isFinite(globalMin)) desired.set('*', globalMin);
    const byCacheKey = this.perCacheKey.get(kind);
    if (byCacheKey) {
      for (const [cacheKey, arr] of byCacheKey) {
        const m = Math.min(globalMin, minOf(arr));
        if (Number.isFinite(m)) desired.set(cacheKey, m);
      }
    }
    let last = this.lastPushed.get(kind);
    if (!last) {
      last = new Map();
      this.lastPushed.set(kind, last);
    }
    for (const [cacheKey, val] of desired) {
      if (last.get(cacheKey) !== val) {
        this.push(kind, cacheKey, val);
        last.set(cacheKey, val);
      }
    }
    for (const cacheKey of [...last.keys()]) {
      if (!desired.has(cacheKey)) {
        this.clear(kind, cacheKey);
        last.delete(cacheKey);
      }
    }
  }
}

/**
 * Serialize a {@link GetOptions} or {@link PutOptions} bundle to the
 * record shape consumed by the native bridge. Shared between
 * {@link MediaCache.get} and {@link MediaCache.put} so both paths emit
 * identical key names - important because the native side persists every
 * field on the entry's request defaults via `applyRequestDefaultsToEntry`.
 */
export function serializeRequestOptions(opts?: PutOptions): Record<string, unknown> {
  const nativeOpts: Record<string, unknown> = {};
  if (!opts) return nativeOpts;
  if (opts.strategy) nativeOpts.strategy = strategyToWire(opts.strategy);
  if (opts.ttl !== undefined) nativeOpts.ttl = opts.ttl;
  if (opts.cacheKey) nativeOpts.cacheKey = opts.cacheKey;
  if (opts.ignoreServerHeaders) nativeOpts.ignoreServerHeaders = true;
  if (opts.tags && opts.tags.length > 0) nativeOpts.tags = opts.tags;
  if (opts.headers && Object.keys(opts.headers).length > 0) nativeOpts.headers = opts.headers;
  if (opts.pinned) nativeOpts.pinned = true;
  if (opts.includeQueryString !== undefined) nativeOpts.includeQueryString = opts.includeQueryString;
  if (opts.retry) nativeOpts.retryConfigJson = JSON.stringify(opts.retry);
  const timeouts = (opts as GetOptions).timeouts;
  if (timeouts) nativeOpts.timeouts = timeouts;
  const maxInMemoryBodyBytes = (opts as GetOptions).maxInMemoryBodyBytes;
  if (maxInMemoryBodyBytes) nativeOpts.maxInMemoryBodyBytes = maxInMemoryBodyBytes;
  if (opts.negativeCache) {
    nativeOpts.negativeCacheJson = JSON.stringify(opts.negativeCache);
  }
  if (opts.priority) nativeOpts.priority = PRIORITY_MAP[opts.priority];
  // Slice get → native sentinels (`-1` = unset, matching the Android/iOS
  // `GetOptions.range`/`rangeSeconds` mapping). A byte `{fromBytes, toBytes}`
  // maps to fromBytes/toBytes (end EXCLUSIVE); a seconds
  // `{fromSeconds, toSeconds}` maps to fromSeconds/toSeconds
  // (progressive-MP4 window - native resolves it via the moov). Mutually
  // exclusive.
  const sliceRange = (opts as GetOptions).range;
  if (sliceRange) {
    if ('fromBytes' in sliceRange || 'toBytes' in sliceRange) {
      const r = sliceRange as ByteRange;
      nativeOpts.fromBytes = r.fromBytes;
      nativeOpts.toBytes = r.toBytes;
    } else {
      const r = sliceRange as SecondsRange;
      nativeOpts.fromSeconds = r.fromSeconds;
      nativeOpts.toSeconds = r.toSeconds;
    }
  }
  // Put-only persistable fields. The native side ignores extras that don't
  // map to a CacheEntry slot, so it's safe to forward them on the get path
  // too - keeps the JS surface simple.
  if (opts.credentials) nativeOpts.credentials = opts.credentials;
  if (opts.naming) nativeOpts.naming = opts.naming;
  if (opts.filename) nativeOpts.filename = opts.filename;
  if (opts.version) nativeOpts.version = opts.version;
  return nativeOpts;
}

/**
 * Serialize {@link StreamingSessionOptions} to the JSON bundle the native
 * streaming view managers parse into a cache `GetOptions` (Android
 * `GetOptions.fromJsonString`) / `mc_get_options_t` (iOS). Used by the
 * `<StreamingVideo>` view-prop path so the streamed video becomes a first-class
 * cache entry honouring ttl/tags/headers/priority/retry/pinned on its range
 * fetches. Wire keys mirror the imperative streaming path (int priority,
 * `headerKeys`/`headerValues` arrays, int `ignoreServerHeaders`); `resolveSignedUrl`
 * is omitted (a callback can't cross the view boundary - resolve the URL in JS).
 * Returns `undefined` when there are no options so the native side keeps the
 * narrow (downloadMode + strategy) path.
 */
export function serializeStreamOptions(
  opts: StreamingSessionOptions | undefined,
  fallbackStrategy: StrategyOption,
): { streamOptionsJson?: string; videoEvictionMode?: VideoShape } {
  if (!opts) return {};
  const { videoEvictionMode, resolveSignedUrl: _resolve, ...getOpts } = opts;
  const bundle: Record<string, unknown> = {};
  bundle.strategy = strategyToWire(getOpts.strategy ?? fallbackStrategy);
  bundle.ttl = getOpts.ttl ?? -1;
  if (getOpts.cacheKey) bundle.cacheKey = getOpts.cacheKey;
  bundle.ignoreServerHeaders = getOpts.ignoreServerHeaders ? 1 : 0;
  if (getOpts.tags && getOpts.tags.length > 0) bundle.tags = getOpts.tags;
  if (getOpts.headers && Object.keys(getOpts.headers).length > 0) {
    bundle.headerKeys = Object.keys(getOpts.headers);
    bundle.headerValues = Object.values(getOpts.headers);
  }
  bundle.pinned = !!getOpts.pinned;
  bundle.priority = PRIORITY_MAP[getOpts.priority ?? 'normal'];
  if (getOpts.includeQueryString !== undefined) {
    bundle.includeQueryString = getOpts.includeQueryString;
  }
  if (getOpts.retry) bundle.retryConfigJson = JSON.stringify(getOpts.retry);
  if (getOpts.timeouts) bundle.timeouts = getOpts.timeouts;
  if (getOpts.maxInMemoryBodyBytes) bundle.maxInMemoryBodyBytes = getOpts.maxInMemoryBodyBytes;
  if (getOpts.prefetchBytes) bundle.prefetchBytes = getOpts.prefetchBytes;
  if (getOpts.prefetchSeconds) bundle.prefetchSeconds = getOpts.prefetchSeconds;
  if (getOpts.fetchAheadSeconds) bundle.fetchAheadSeconds = getOpts.fetchAheadSeconds;
  // Omitted rather than defaulted: the native resolver promotes an unset
  // storage shape to `chunk` for chunk eviction but refuses an explicit
  // `whole`, so writing one in here would change the outcome.
  if (getOpts.videoStorageMode) bundle.videoStorageMode = getOpts.videoStorageMode;
  if (videoEvictionMode) bundle.videoEvictionMode = videoEvictionMode;
  if (getOpts.chunkSizeBytes) bundle.chunkSizeBytes = getOpts.chunkSizeBytes;
  if (getOpts.bitrate) bundle.bitrate = getOpts.bitrate;
  return { streamOptionsJson: JSON.stringify(bundle), videoEvictionMode };
}

/**
 * Serialize a {@link VideoMemberStoreConfig} to the wire dict the native
 * `createVideoMemberStore` parses (mirrors the Swift/Kotlin config marshalling:
 * `-1` for unset TTLs, header arrays). `hasResolver` arms the
 * native→JS signed-URL resolver round-trip; the resolver function itself never
 * crosses the bridge.
 */
export function serializeVideoMemberStoreConfig(
  config: VideoMemberStoreConfig | undefined,
  hasResolver: boolean,
): Record<string, unknown> {
  const c = config ?? {};
  const bundle: Record<string, unknown> = {
    strategy: strategyToWire(c.strategy ?? 'cache-first'),
    manifestTtl: c.manifestTtl ?? -1,
    segmentTtl: c.segmentTtl ?? -1,
    keyTtl: c.keyTtl ?? -1,
    includeQueryString: c.includeQueryString ?? true,
    chunkSizeBytes: c.chunkSizeBytes ?? 0,
    hasResolver,
  };
  if (c.headers && Object.keys(c.headers).length > 0) {
    bundle.headerKeys = Object.keys(c.headers);
    bundle.headerValues = Object.values(c.headers);
  }
  if (c.cacheKey) bundle.cacheKey = c.cacheKey;
  if (c.videoEvictionMode) bundle.videoEvictionMode = c.videoEvictionMode;
  if (c.format) bundle.format = c.format;
  // Parent-entry request defaults (mirror serializeNativeOpts).
  bundle.ttl = c.ttl ?? -1;
  if (c.tags && c.tags.length > 0) bundle.tags = c.tags;
  if (c.pinned != null) bundle.pinned = c.pinned;
  if (c.priority) bundle.priority = PRIORITY_MAP[c.priority];
  if (c.credentials) bundle.credentials = c.credentials;
  if (c.version) bundle.version = c.version;
  if (c.ignoreServerHeaders != null) {
    bundle.ignoreServerHeaders = c.ignoreServerHeaders;
  }
  if (c.retry) bundle.retryConfigJson = JSON.stringify(c.retry);
  if (c.timeouts) bundle.timeouts = c.timeouts;
  return bundle;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/**
 * Encode a Uint8Array to a base64 string. Used by {@link MediaCache.put}
 * to serialize blob bytes for the bridge - RN's `NativeModules`
 * marshalling can't carry binary data directly, and we want the same code
 * path on both new arch (TurboModule) and old arch.
 *
 * Stays dependency-free; ~the same shape every base64 polyfill ships.
 * Hot path is synchronous because the bridge call is already
 * Promise-wrapped on the native side.
 */
function arrayBufferToBase64(bytes: Uint8Array): string {
  let result = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const a = bytes[i] as number;
    const b = bytes[i + 1] as number;
    const c = bytes[i + 2] as number;
    result += BASE64_CHARS[a >> 2];
    result += BASE64_CHARS[((a & 0x03) << 4) | (b >> 4)];
    result += BASE64_CHARS[((b & 0x0f) << 2) | (c >> 6)];
    result += BASE64_CHARS[c & 0x3f];
  }
  if (i < bytes.length) {
    const a = bytes[i] as number;
    const b = i + 1 < bytes.length ? (bytes[i + 1] as number) : 0;
    result += BASE64_CHARS[a >> 2];
    result += BASE64_CHARS[((a & 0x03) << 4) | (b >> 4)];
    if (i + 1 < bytes.length) {
      result += BASE64_CHARS[(b & 0x0f) << 2];
      result += '=';
    } else {
      result += '==';
    }
  }
  return result;
}

/**
 * Strip the `file://` URI scheme from a path. `expo-file-system`,
 * `react-native-fs`, and Capacitor's `Filesystem.getUri()` return
 * `file:///absolute/path`, but the native side wants the plain absolute
 * path (`std::filesystem` and `java.io.File` both reject the scheme).
 *
 * Idempotent - paths that already lack the scheme are returned unchanged.
 * Handles both `file://` (browser-style) and `file:` (rare iOS shapes).
 */
function stripFileUriScheme(p: string): string {
  if (p.startsWith('file:///')) return p.slice('file://'.length);
  if (p.startsWith('file://')) return p.slice('file://'.length);
  if (p.startsWith('file:/')) return p.slice('file:'.length);
  return p;
}

/** Anything of the shape `scheme:` - `file:`, `http:`, `content:`, `asset:`. */
const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;

/**
 * Turn the absolute path the native side reports into a `file://` URI.
 *
 * The C++ core hands back a bare `std::filesystem::path`, which is what the
 * Kotlin and Swift SDKs want - `BitmapFactory.decodeFile`, `File`, and
 * ExoPlayer (which reads a null scheme as a local file) all take one. React
 * Native is the odd one out: `Uri.parse` on a path with no scheme leaves
 * `scheme == null`, and `ImageSource` reads that as the *name of a bundled
 * drawable*, so it resolves to `Uri.EMPTY`, logs `Image source "…" doesn't
 * exist`, and quietly renders a transparent bitmap. `fetch()` rejects it too.
 *
 * Each segment is percent-encoded because a cache key can contain characters
 * that are not legal in a URI. A space is the common one, and `NSURL` returns
 * nil for it, which would fail the same way on iOS. A literal `#` or `?` would
 * be worse than a failure: it would silently truncate the path. Both platforms
 * read the path back decoded (`Uri.getPath`, `URL.path`), so this round-trips.
 *
 * Only the outward-facing value is rewritten. Body reads keep using the raw
 * path and the cache key, so no caller has to undo this.
 */
function toFileUri(src: string): string {
  // A scheme means someone already decided what this is: a streaming proxy
  // URL, or a path a `cacheWillRead` plugin rewrote.
  if (!src || URI_SCHEME_RE.test(src)) return src;
  if (!src.startsWith('/')) return src;
  return `file://${src.split('/').map(encodeURIComponent).join('/')}`;
}

export function serializeConfig(config: NativeMediaCacheConfig): NativeCreateConfig {
  return {
    name: config.name,
    location: config.location ?? 'cache',
    basePath: config.basePath,
    maxSizeBytes: config.maxSizeBytes ?? 500 * 1024 * 1024,
    strategy: strategyToWire(config.strategy ?? 'cache-first'),
    ...(config.strategies?.length ? { strategies: config.strategies.map(strategyDescriptor) } : {}),
    ttl: config.ttl ?? -1,
    maxConcurrentDownloads: config.maxConcurrentDownloads ?? 0,
    cleanupIntervalMs: config.cleanupIntervalMs ?? 3_600_000,
    downloadProgressIntervalMs: config.downloadProgressIntervalMs ?? 100,
    downloadProgressMinBytes: config.downloadProgressMinBytes ?? 0,
    cacheProgressIntervalMs: config.cacheProgressIntervalMs ?? 100,
    cacheProgressMinBytes: config.cacheProgressMinBytes ?? 0,
    logLevel: config.logLevel ?? 'warn',
    redactUrls: config.redactUrls ?? true,
    // With no JS sink installed there is nothing for native to forward to, and
    // logcat / os_log - which `npx react-native log-*` already shows - is the
    // cheaper place for those records to land.
    forwardLogs: config.logger !== undefined && config.logLevel !== 'silent',
    forwardTrace: config.forwardTrace ?? false,
    retryConfigJson: config.retry ? JSON.stringify(config.retry) : null,
    ...(config.timeouts ? { timeouts: config.timeouts } : {}),
    negativeCacheJson: config.negativeCache
      ? JSON.stringify(config.negativeCache)
      : null,
    evictionPolicy: evictionPolicyToWire(config.evictionPolicy ?? 'decay'),
    decayHalfLifeMs: config.decayHalfLifeMs ?? 604_800_000,
    sizeWeight: config.sizeWeight ?? 0,
    ageWeight: config.ageWeight ?? 0,
    proactiveSweepEnabled: config.proactiveSweep?.enabled ?? false,
    proactiveSweepTargetPct: config.proactiveSweep?.targetPercent ?? 50,
    proactiveSweepIntervalHours: config.proactiveSweep?.intervalHours ?? 24,
    idleDecayEnabled: config.idleCacheDecay?.enabled ?? false,
    idleDecayHalfLifeDays: config.idleCacheDecay?.halfLifeDays ?? 7,
    idleDecayMinBudgetBytes: config.idleCacheDecay?.minBudgetBytes ?? 0,
    idleDecaySweepIntervalHours: config.idleCacheDecay?.sweepIntervalHours ?? 12,
    includeQueryString: config.includeQueryString ?? true,
    // C-ABI encoding: -1 = unlimited (default), 0 = never, >0 = seconds.
    staleIfError:
      config.staleIfError === undefined || config.staleIfError === true
        ? -1
        : config.staleIfError === false
          ? 0
          : config.staleIfError,
    maxInMemoryBodyBytes: config.maxInMemoryBodyBytes ?? 0,
    layout: config.layout ?? 'mirror',
    naming: config.naming ?? 'original',
    ignoreServerHeaders: config.ignoreServerHeaders ?? false,
    cookies: config.cookies ?? true,
    // Null rather than 'whole' for the two shapes: an unset storage mode is
    // promoted to 'chunk' to honour chunk eviction, where an explicit 'whole'
    // refuses it, so defaulting here would silently pick the other outcome.
    videoStorageMode: config.videoStorageMode ?? null,
    videoEvictionMode: config.videoEvictionMode ?? null,
    chunkSizeBytes: config.chunkSizeBytes ?? 4 * 1024 * 1024,
    videoPrefetchBytes: config.videoPrefetch?.prefetchBytes ?? 0,
    videoPrefetchSeconds: config.videoPrefetch?.prefetchSeconds ?? 0,
    videoFetchAheadSeconds: config.videoPrefetch?.fetchAheadSeconds ?? 0,
    videoDownloadMode: config.videoPrefetch?.downloadMode ?? 'progressive',
    plugins: (config.plugins ?? []).map((p) => {
      if (typeof p === 'string') return { type: p };
      const out: { type: string; [k: string]: number | string | boolean } = {
        type: p.type,
      };
      for (const k of Object.keys(p)) {
        if (k === 'type') continue;
        const v = (p as Record<string, unknown>)[k];
        if (
          typeof v === 'string' ||
          typeof v === 'number' ||
          typeof v === 'boolean'
        ) {
          out[k] = v;
        }
      }
      return out;
    }),
    storageAdapterType: config.storageAdapterType?.trim()
      ? config.storageAdapterType
      : null,
    storageAdapterConfigJson:
      config.storageAdapterConfig && Object.keys(config.storageAdapterConfig).length
        ? JSON.stringify(config.storageAdapterConfig)
        : null,
    indexAdapterType: config.indexAdapterType?.trim()
      ? config.indexAdapterType
      : null,
    indexAdapterConfigJson:
      config.indexAdapterConfig && Object.keys(config.indexAdapterConfig).length
        ? JSON.stringify(config.indexAdapterConfig)
        : null,
    // Index write cadence + cross-realm coherence (index-persistence §5) -
    // canonical nested shape parsed by the shared C++ config parser.
    indexPersistence: config.indexPersistence
      ? {
          mode: config.indexPersistence.mode ?? 'auto',
          debounceMs: config.indexPersistence.debounceMs ?? 100,
          maxDelayMs: config.indexPersistence.maxDelayMs ?? 1000,
          maxBatch: config.indexPersistence.maxBatch ?? 256,
        }
      : null,
    indexCoherence: config.indexCoherence
      ? {
          shared: config.indexCoherence.shared ?? false,
          readThrough:
            config.indexCoherence.readThrough ?? config.indexCoherence.shared ?? false,
          staleMs: config.indexCoherence.staleMs ?? 0,
        }
      : null,
    // Storage-pressure eviction (storage-pressure design §2.1) - same
    // canonical nested shape the shared C++ config parser understands.
    storagePressure: config.storagePressure?.enabled
      ? {
          enabled: true,
          thresholdBytes: config.storagePressure.thresholdBytes ?? 1024 * 1024 * 1024,
          targetFreeBytes:
            config.storagePressure.targetFreeBytes ?? 2 * 1024 * 1024 * 1024,
          minBudgetBytes: config.storagePressure.minBudgetBytes ?? 10 * 1024 * 1024,
          aggressiveness: config.storagePressure.aggressiveness ?? 'moderate',
          cooldownMs: config.storagePressure.cooldownMs ?? 60_000,
        }
      : null,
    // Index sync. Sent unconditionally, unlike the groups above: its defaults
    // are "do something" (reconcile after init), so an absent group would let
    // the native side fall back to its own idea of the defaults rather than
    // this SDK's. The other groups default to off, where absence is the same
    // thing as the default.
    sync: {
      onStartup: config.sync?.onStartup ?? true,
      periodic: config.sync?.periodic ?? config.sync?.intervalMs !== undefined,
      intervalMs: config.sync?.intervalMs ?? 3_600_000,
      removeOrphanedFiles: config.sync?.removeOrphanedFiles ?? false,
    },
  };
}

/**
 * A native `MediaCacheEvent` payload as a {@link CacheEvent} - one builder for
 * `on`, `onForCacheKey` and `once`, so all three deliver the same fields.
 *
 * Carries what the shared `MediaCache` contract names differently from the
 * bridge, as the JS engine reports it: `error` beside `reason`, `sizeBytes` as
 * bytes received on `downloadProgress`, and no `totalBytes` while the total is
 * unknown - the store keeps the last known total over an absent one, where a
 * zero would overwrite it.
 */
function toCacheEvent(type: EventType, data: any): CacheEvent {
  // `bytesReceived` only appears on bridges that emit it; zero-default for
  // older builds keeps the event shape stable.
  const bytesReceived: number = data.bytesReceived ?? 0;
  return {
    type,
    cacheKey: data.cacheKey,
    sizeBytes: type === 'downloadProgress' && bytesReceived > 0 ? bytesReceived : data.sizeBytes,
    percent: data.percent,
    bytesReceived,
    totalBytes: data.totalBytes > 0 ? data.totalBytes : undefined,
    // `ranges` rides `cacheProgress` events on bridges that attach them;
    // undefined elsewhere. Payload-driven buffer bar.
    ranges: Array.isArray(data.ranges)
      ? data.ranges.map((r: any) => ({ fromBytes: r.fromBytes, toBytes: r.toBytes }))
      : undefined,
    // `reason` and the negative-cache trio ride only the event types that carry
    // them, so these stay undefined on everything else rather than reading as a
    // falsy 0 that means something.
    reason: data.reason,
    error: data.reason,
    httpStatus: data.httpStatus,
    consecutiveFailures: data.consecutiveFailures,
    suppressUntil: data.suppressUntil,
  };
}

/**
 * The slice of `globalThis.__mc_index` (`cpp/JSIIndexInstaller.cpp`) the sync
 * reads use. Read through a cast rather than declared globally: the core
 * declares the same global with its own type, and an app compiling both
 * packages would see two declarations disagree.
 */
interface IndexReader {
  get(instanceId: number, cacheKey: string): CacheEntry | null;
}

let _cachedNm: MediaCacheNativeModule | undefined;

function getNativeModule(): MediaCacheNativeModule {
  if (_cachedNm) return _cachedNm;

  // New arch: TurboModule (JSI-backed, codegen spec)
  try {
    const turbo = TurboModuleRegistry.get('MediaCacheNative') as unknown as MediaCacheNativeModule | null;
    if (turbo) {
      _cachedNm = turbo;
      return turbo;
    }
  } catch {
    // TurboModuleRegistry not available on old arch
  }

  // Old arch: legacy bridge
  const nm = NativeModules.MediaCacheNative as MediaCacheNativeModule | undefined;
  if (nm) {
    _cachedNm = nm;
    return nm;
  }

  throw new Error(
    'media-cache-react-native: Native module not found. ' +
      'Make sure the package is properly linked.',
  );
}

/**
 * A media cache on the native C++ core, through the bridge and JSI.
 *
 * Implements the shared {@link MediaCache} contract, so it is interchangeable
 * with the JS engine's cache wherever that type is taken. Everything else
 * here - signed URLs, storage pressure, raw streaming sessions, the member
 * plumbing the video components use - is reachable by holding this class.
 */
export class NativeMediaCache implements MediaCache {
  /**
   * Mints the per-`get()` identity that makes `handle.cancel()` subscriber-aware
   * (see {@link get}). Starts at 1 because the engine reads 0 as "no identity".
   */
  private static _requestIdCounter = 0;

  /** Handles still loading, by key, so {@link cancelDownload} can settle them. */
  private _liveHandles = new Map<string, Set<Handle>>();

  private _nm: MediaCacheNativeModule;
  private _instanceId: number;
  private _destroyed = false;
  private _configResolver?: SignedUrlResolver;
  /**
   * Pre-bound base64 reader used by `attachBodyMethods()` as the bridge
   * fallback when the JSI host fn isn't installed. We bind once per
   * instance so every `CachedMedia` returned from this cache routes
   * back to the same native cache by `instanceId`.
   *
   * Undefined when the native module doesn't implement `readBytes` -
   * older builds, or non-RN test mocks. In that case body methods will
   * fall through to `fetch(src)`, which is fine on web/Capacitor and
   * exercised in the vitest unit tests.
   */
  private _bridgeReader?: BridgeReader;
  /**
   * Cache-level `includeQueryString` default. Captured at construction
   * so synchronous JS key resolution (in `Handle`) can match the
   * native side without an async bridge round-trip per `get()` call.
   * `true` matches the C++ default in `mediacache::Config`.
   */
  private _includeQueryString: boolean;
  /**
   * Subscription-driven native producer cadence (design §10). Populated by
   * `handle.on(...)` (per-key) and keyless `cache.on(...)` (global) for progress
   * events; pushes resolved intervals to `nm.setProgressCadence` and relaxes via
   * `nm.clearProgressCadence`. Inert on native builds without those methods.
   */
  private _cadence: NativeProgressCadence;

  /**
   * This instance's logger. Records the bridge emits go here, and so do the
   * ones forwarded up from the Kotlin/Swift SDKs and the C++ core - one sink
   * for the whole stack. Readable because the hooks' store reports through it.
   * @internal
   */
  readonly _log: Log;
  private _logSubscription?: { remove(): void };
  /** Whether a JSI index read has failed yet, so only the first one warns. */
  private _indexReadFailed = false;

  private constructor(
    nm: MediaCacheNativeModule,
    instanceId: number,
    includeQueryString: boolean,
    log: Log,
    configResolver?: SignedUrlResolver,
  ) {
    this._nm = nm;
    this._instanceId = instanceId;
    this._configResolver = configResolver;
    this._includeQueryString = includeQueryString;
    this._log = log;
    if (typeof nm.readBytes === 'function') {
      this._bridgeReader = (cacheKey: string) => nm.readBytes!(instanceId, cacheKey);
    }
    this._cadence = new NativeProgressCadence(
      (kind, cacheKey, intervalMs) => {
        // minBytes stays at the configured default (subscriptions drive only
        // the time interval via `everyMs`), signalled with the -1 sentinel.
        nm.setProgressCadence?.(instanceId, kind, cacheKey, intervalMs, -1);
      },
      (kind, cacheKey) => {
        nm.clearProgressCadence?.(instanceId, kind, cacheKey);
      },
    );
  }

  /**
   * Register a subscriber's requested producer cadence for `eventType`
   * (design §10). No-op for non-progress event types or a non-positive
   * `everyMs`. `cacheKey === null` registers a global (keyless `cache.on`) floor.
   * Returns a disposer that relaxes the producer when the finest observer
   * leaves.
   */
  private registerCadence(
    eventType: EventType,
    cacheKey: string | null,
    everyMs: number | undefined,
  ): () => void {
    const kind = EVENT_TO_PROGRESS_KIND[eventType];
    if (kind === undefined) return () => {};
    return this._cadence.register(kind, cacheKey, everyMs);
  }

  static async create(config: NativeMediaCacheConfig): Promise<NativeMediaCache> {
    const nm = getNativeModule();
    const log = createLog({
      sink: config.logger,
      level: config.logLevel,
      redactUrls: config.redactUrls,
      defaults: { cacheId: config.name },
    });
    const instanceId = await nm.create(serializeConfig(config));
    const cache = new NativeMediaCache(
      nm,
      instanceId,
      config.includeQueryString ?? true,
      log,
      config.resolveSignedUrl,
    );
    if (config.logger !== undefined && config.logLevel !== 'silent') {
      cache.subscribeToNativeLogs();
    }
    // Now rather than on the first body read, `put` or composite access, so
    // the sync reads and the hooks' index store start on the fast path.
    // Idempotent, and a no-op where the install already ran eagerly (iOS
    // bridgeless, from `getTurboModule:`).
    tryInstallJSI(nm, log);
    return cache;
  }

  /**
   * Routes records emitted below JavaScript - by the Kotlin/Swift SDK and by
   * the C++ core under it - into this cache's logger, so an app installs one
   * sink and sees the whole stack rather than only its JS third.
   *
   * They arrive already levelled and already redacted by the side that emitted
   * them, and asynchronously: a record can land slightly after the JS line that
   * caused it. Each one carries a `thread` field for untangling that.
   */
  private subscribeToNativeLogs(): void {
    let emitter: NativeEventEmitter | undefined;
    try {
      emitter = new NativeEventEmitter(this._nm as never);
    } catch {
      emitter = undefined;
    }
    if (!emitter) {
      this._log.debug(LogEvent.configOptionDowngraded, {
        field: 'logger',
        reason: 'no-native-event-emitter',
      });
      return;
    }
    this._logSubscription = emitter.addListener(
      'MediaCacheLogEvent',
      (data: { instanceId?: number; level?: string; event?: string; context?: LogContext }) => {
        if (data?.instanceId !== this._instanceId) return;
        const level = data.level as EmittableLevel | undefined;
        if (!level || !data.event) return;
        this._log.deliver(level, data.event, data.context);
      },
    );
  }

  get instanceId(): number {
    return this._instanceId;
  }

  /** @internal */
  get _nativeInstanceId(): number {
    return this._instanceId;
  }

  private ensureAlive(): void {
    if (this._destroyed) {
      throw new Error('MediaCache instance has been destroyed');
    }
  }

  async destroy(): Promise<void> {
    if (this._destroyed) return;
    this._destroyed = true;
    try {
      await this._nm.destroy(this._instanceId);
    } catch (error) {
      // Nothing above can act on this - the instance is gone either way - but a
      // native teardown that failed is exactly what a later "why is this cache
      // still holding files" investigation needs to find.
      this._log.error(LogEvent.bridgeCallFailed, { method: 'destroy', error: asError(error) });
      throw error;
    } finally {
      // Last, so records emitted while native tears down still have a route.
      this._logSubscription?.remove();
      this._logSubscription = undefined;
    }
  }

  /**
   * Resolve the cache key for `(url, opts)` *without* dispatching a
   * fetch. `opts.cacheKey` (when set) wins; otherwise the URL is
   * normalised - query string stripped per `opts.includeQueryString`
   * (with the cache-level default as fallback).
   *
   * Mirrors `MediaCache.cacheKey(...)` on Swift / Kotlin and
   * `cache.events` key resolution in the canonical JS package - the
   * three implementations MUST agree byte-for-byte for cross-platform
   * tests to pass.
   */
  cacheKey(url: string, opts?: GetOptions): string {
    if (opts?.cacheKey) return opts.cacheKey;
    const includeQs = opts?.includeQueryString ?? this._includeQueryString;
    if (includeQs) return url;
    const qIdx = url.indexOf('?');
    return qIdx === -1 ? url : url.slice(0, qIdx);
  }

  /**
   * Fetch (or read from cache) and return a {@link Handle}: a
   * `Promise<CachedMedia>` that also carries `.on(...)`, `.onChange(...)`,
   * `.cancel()`, `.setPriority(...)`, `.state`, etc.
   *
   * The awaitable REJECTS whenever there is no entry to resolve with - a
   * failed download with nothing servable cached (`GET_FAILED`), a
   * `cache-only` miss (`CACHE_ONLY_MISS`), a cancel (an `AbortError`), or a
   * soft miss such as an unresolvable seconds-range window - matching the JS
   * core's "response or throw" contract.
   */
  get(url: string, opts?: GetOptions): Handle {
    this.ensureAlive();

    const cacheKey = this.cacheKey(url, opts);
    // Identity for this one fetch, so `handle.cancel()` can say "*this* caller is
    // done" rather than "stop this key". Several handles on the same key share
    // one download in the native engine; without an id the first cancel would
    // abort it for all of them and discard the bytes. (Unrelated to the
    // `requestId` used by the signed-URL round trip - that one names a reply,
    // this one names a caller.)
    const requestId = ++NativeMediaCache._requestIdCounter;
    const promise = this._performGet(url, opts, requestId);

    const handle = createHandle({
      cache: {
        instanceId: this._instanceId,
        nm: this._nm,
        // Per-key native registration, so this handle's subscriptions don't
        // open the core's progress gate for every other in-flight download.
        subscribe: (type, cb) => this.onForCacheKey(type, cacheKey, cb),
        // Per-key producer-cadence retuning for `handle.on(type, …, {everyMs})`
        // - bound to this handle's key (design §10).
        registerCadence: (type, everyMs) => this.registerCadence(type, cacheKey, everyMs),
        revalidate: (options) => this.revalidate(cacheKey, options),
        log: this._log,
      },
      url,
      cacheKey,
      options: opts ?? {},
      promise,
      requestId,
    });

    const live = this._liveHandles.get(cacheKey) ?? new Set();
    this._liveHandles.set(cacheKey, live);
    live.add(handle);
    const forget = () => {
      live.delete(handle);
      if (live.size === 0 && this._liveHandles.get(cacheKey) === live) this._liveHandles.delete(cacheKey);
    };
    promise.then(forget, forget);

    const onProgress = opts?.onProgress;
    if (onProgress) {
      const off = handle.on('downloadProgress', (e) =>
        onProgress({
          bytesReceived: e.bytesReceived ?? 0,
          totalBytes: e.totalBytes ?? null,
          percent: e.percent ?? 0,
        }),
      );
      handle.then(off, off);
    }
    return handle;
  }

  /**
   * Subscribe-only handle for a key already in flight (e.g. another
   * call site initiated `cache.get(...)`). Skips the fetch dispatch
   * but installs the same per-key listener machinery - the caller
   * gets a handle that observes the in-flight download without
   * starting a new one. The native engine's de-duplication ensures
   * `cache.get(url)` and a parallel `cache.handle(url)` share a
   * single underlying download.
   */
  handle(url: string, opts?: GetOptions): Handle {
    return this.get(url, opts);
  }

  /**
   * Internal: the original `get()` implementation, returns a Promise
   * for the resolved {@link CachedMedia} (or `null` for soft misses;
   * hard failures - including cache-only misses - reject with the
   * native error). Wrapped by the public `get()` into a {@link Handle}.
   */
  /** A network-only reply reads its body from native, which holds it until released. */
  private _toCachedMedia(reply: HeldBodyReply): CachedMedia {
    const { heldBody, ...wire } = reply;
    if (heldBody === undefined) return attachBodyMethods(wire, this._bridgeReader);
    const nm = this._nm;
    const bridge = nm.readHeldBody?.bind(nm);
    const media = attachBodyMethods(wire, undefined, () => readHeldBytes(heldBody, bridge));
    tryInstallJSI(nm, this._log);
    holdBodyWhileReachable(media, heldBody);
    return media;
  }

  private async _performGet(
    url: string,
    opts?: GetOptions,
    requestId = 0,
  ): Promise<CachedMedia | null> {
    const resolver = opts?.resolveSignedUrl ?? this._configResolver;
    let fetchUrl = url;
    const cacheKey = opts?.cacheKey ?? url;

    if (resolver) {
      const resolved = await resolver(cacheKey);
      if (resolved?.url) {
        fetchUrl = resolved.url;
      }
    }

    const nativeOpts = serializeRequestOptions(opts);
    // Per-call identity for subscriber-aware cancellation; omitted when 0 so the
    // wire shape is unchanged for callers with no handle to cancel through.
    if (requestId !== 0) nativeOpts.requestId = requestId;
    // Strategy + ttl are intentionally NOT force-injected here: the native
    // bridge reads a present `strategy` key as "caller specified it", which
    // short-circuits the 3-tier resolver (call > entry > cache.strategy).
    // Letting `serializeRequestOptions` omit the field when the caller
    // omitted it lets a cache created with `strategy: 'network-first'`
    // actually drive bare `get()`s - see the
    // `strategy: network-first at cache-creation applies to bare gets`
    // e2e case in examples/rn.
    if (resolver) {
      nativeOpts.cacheKey = cacheKey;
    } else if (opts?.cacheKey) {
      nativeOpts.cacheKey = opts.cacheKey;
    }

    const callNative = async (u: string): Promise<CachedMedia | null> => {
      try {
        const r = await this._nm.get(this._instanceId, u, nativeOpts);
        return r ? this._toCachedMedia(r) : null;
      } catch (e) {
        const msg = (e as Error)?.message ?? String(e);
        if (resolver && /\b403\b|forbidden/i.test(msg)) {
          return null;
        }
        throw e;
      }
    };

    let result = await callNative(fetchUrl);
    const canRetry = resolver && (opts?.strategy === undefined || strategyTypeOf(opts.strategy) !== 'cache-only');
    if (result == null && canRetry) {
      const retry = await resolver!(cacheKey);
      if (retry?.url && retry.url !== fetchUrl) {
        result = await callNative(retry.url);
      }
    }
    return result;
  }

  /**
   * Warm one or more whole-resource entries ahead of first use - the native
   * analogue of web `cache.prefetch()`. Fire-and-forget: resolves once every
   * request has been *enqueued* (each underlying `get` runs detached), never
   * rejects on a per-URL failure, and is a no-op over an already-fresh entry
   * (the native engine de-dupes / short-circuits fresh hits). Requests default
   * to `priority: 'low'` unless an item/shared option overrides.
   *
   * Three call forms, matching the cross-platform contract:
   *  - `prefetch(url, options?)` - a single URL (`options` are that URL's own,
   *    so a `cacheKey` is allowed here).
   *  - `prefetch(urls[], sharedOptions?)` - many URLs sharing one option set.
   *  - `prefetch(items[], sharedOptions?)` - per-URL {@link PrefetchItem}
   *    options; item wins over shared (tags union), a shared `cacheKey` is
   *    ignored (would collide across URLs; dev-mode warning).
   */
  async prefetch(
    input: string | string[] | PrefetchItem[],
    sharedOptions: GetOptions = {},
  ): Promise<void> {
    this.ensureAlive();

    // Normalize the three call forms to one per-URL entry list.
    let items: PrefetchItem[];
    let shared = sharedOptions;
    if (typeof input === 'string') {
      // Single URL: `sharedOptions` are *this URL's* options (cacheKey allowed).
      items = [{ url: input, options: sharedOptions }];
      shared = {};
    } else if (input.length === 0) {
      return; // nothing to warm
    } else if (typeof input[0] === 'string') {
      items = (input as string[]).map((url) => ({ url }));
    } else {
      items = input as PrefetchItem[];
    }

    // `cacheKey` can't be shared across a batch - every URL would collide onto
    // the same key. Strip it from the shared layer (dev-mode warn); per-item
    // `cacheKey` is honored via the merge below.
    if (shared.cacheKey !== undefined) {
      this._log.warn(LogEvent.apiMisuse, {
        method: 'prefetch',
        field: 'cacheKey',
        reason:
          "'cacheKey' on shared prefetch options would collide across URLs; ignored. " +
          'Set a per-item cacheKey via prefetch([{ url, options: { cacheKey } }]).',
      });
      const { cacheKey: _ignored, ...rest } = shared;
      shared = rest;
    }

    // Fire-and-forget: never reject per URL; resolve once every request has
    // been enqueued. `_performGet` de-dupes fresh hits natively, so warming an
    // already-cached entry is a cheap no-op.
    await Promise.allSettled(
      items.map((item) =>
        this._performGet(item.url, mergePrefetchOptions(shared, item.options)),
      ),
    );
  }

  /**
   * Is there an entry for this URL or cache key? Accepts either - the argument
   * is tried as a key first, then resolved as a URL.
   *
   * Existence only: an expired entry answers `true`, and so does a video with
   * a single byte range cached.
   */
  async has(urlOrCacheKey: string): Promise<boolean> {
    this.ensureAlive();
    return this._nm.has(this._instanceId, urlOrCacheKey);
  }

  /**
   * Insert a fully-formed blob into the cache without going through the
   * fetch path. Mirrors `MediaCache.put` on every other binding (web,
   * Swift, Kotlin, Flutter, Capacitor).
   *
   * **URL handling.** `url` may be `null` for "URL-less" puts - in that
   * case `options.cacheKey` is REQUIRED (throws otherwise). When a URL is
   * provided, it is stored on the entry and used for refetches once the
   * entry expires. URL-less entries are evicted on TTL expiry rather than
   * refetched.
   *
   * **Option persistence.** Every persistable field on `options` is
   * written onto the resulting entry as a "request default" and replayed
   * on later refetches via the 3-tier resolver.
   *
   * **Wire format - two-tier dispatch.** When the JSI write fast path
   * is installed (`globalThis.__mc_writeBytes`, mirrors the body-read
   * fast path), bytes go zero-copy into the cache via a synchronous
   * JSI host fn - no base64 encode, no JSON marshalling, no async
   * bridge round-trip. When it isn't (e.g. install hasn't landed yet
   * or this is a unit-test mock), JS falls back to the bridge `put`
   * which serialises bytes as a base64 string. Both paths produce
   * identical observable behaviour; the JSI path is strictly faster.
   * See `jsi-bridge.ts` for the full dispatch chain.
   */
  async put(
    url: string | null,
    data: PutData,
    options?: PutOptions,
  ): Promise<string> {
    this.ensureAlive();
    if ((url == null || url === '') && !options?.cacheKey) {
      throw new Error('MediaCache.put: cacheKey is required when url is null');
    }
    const nativeOpts = serializeRequestOptions(options);

    // Filepath dispatch - bytes never cross the bridge. The native side
    // either renames the file into the cache (move=true; rename(2),
    // atomic on same FS, copy + unlink across FS) or copies it.
    if (isPutFilePath(data)) {
      if (!data.path || typeof data.path !== 'string') {
        throw new Error('MediaCache.put: { path } must be a non-empty string');
      }
      // Normalise common URI prefixes - `expo-file-system`, `react-native-fs`
      // and Capacitor's `Filesystem.getUri()` all return `file:///...` URIs,
      // but `std::filesystem` (C++) and `java.io.File` (Android) want a
      // plain absolute path. Stripping here means callers can pass either.
      const srcPath = stripFileUriScheme(data.path);
      return this._nm.putFromPath(
        this._instanceId, url, srcPath, data.move === true, nativeOpts,
      );
    }

    // Make sure the JSI install has been attempted. Both `__mc_readBytes`
    // and `__mc_writeBytes` are installed atomically by the same native
    // entry point, so this also primes the read fast path.
    tryInstallJSI(this._nm, this._log);

    // Binary / base64 dispatch.
    //
    // JSI fast path (when installed): bytes go zero-copy. For base64
    // string input we decode in JS first - the native host fn deals
    // with raw bytes only, keeping the C++ surface narrow.
    //
    // Bridge fallback: ship base64 over JSON. Same wire shape as
    // before this change.
    if (typeof globalThis.__mc_writeBytes === 'function') {
      let buf: ArrayBuffer;
      if (typeof data === 'string') {
        buf = base64ToArrayBuffer(data);
      } else if (data instanceof ArrayBuffer) {
        buf = data;
      } else {
        // Uint8Array / TypedArray with a possibly-offset byteOffset.
        // `slice()` materialises a fresh, tightly-packed ArrayBuffer
        // so the C++ side gets `bytes[0..size)` with no offset to
        // re-derive - matters for SharedArrayBuffer-backed views and
        // for `Uint8Array` returned from `subarray()`.
        const view = data;
        buf = view.buffer.slice(
          view.byteOffset,
          view.byteOffset + view.byteLength,
        ) as ArrayBuffer;
      }
      // Sync host fn - wrap the result in `Promise.resolve` so the
      // public `put()` signature stays `async`. Throws surface as
      // promise rejections, matching the bridge `put` error path.
      return globalThis.__mc_writeBytes(this._instanceId, url, buf, nativeOpts);
    }

    let b64: string;
    if (typeof data === 'string') {
      b64 = data;
    } else {
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      b64 = arrayBufferToBase64(u8);
    }
    return this._nm.put(this._instanceId, url, b64, nativeOpts);
  }

  /**
   * Read a byte range `[fromBytes, toBytes)` (`toBytes` EXCLUSIVE) from a cached entry as
   * an `ArrayBuffer`, spanning segment boundaries in `segmented` storage mode.
   * The cross-binding read-back companion to `get({ range })` - use it after a
   * slice get to pull the warmed bytes without re-fetching.
   *
   * **Two-tier dispatch** (identical to `get`/`put`): the new-arch JSI host
   * fn `__mc_readRange` returns the bytes zero-copy; old arch falls back to the
   * base64 `nm.readRange` bridge. Returns `null` when the range isn't fully
   * present in the cache (no implicit network fetch - call `get({range})` to
   * gap-fill first).
   */
  async readRange(
    cacheKey: string,
    start: number,
    end: number,
  ): Promise<ArrayBuffer | null> {
    this.ensureAlive();
    if (start < 0 || !(end > start)) {
      throw new Error(
        `MediaCache.readRange: invalid range [${start}, ${end}) - need 0 <= start < end`,
      );
    }
    tryInstallJSI(this._nm, this._log);
    const nm = this._nm;
    const instanceId = this._instanceId;
    const bridge = nm.readRange
      ? (k: string, s: number, e: number) => nm.readRange!(instanceId, k, s, e)
      : undefined;
    return readRangeBytes(instanceId, cacheKey, start, end, bridge);
  }

  /**
   * Registers this cache with range-source under `name`, for alpha-video and
   * alpha-video-gpu: `<AlphaVideoView source={{ uri, dataSource: name }} />`
   * then streams through the cache. Resolves false when the app has no
   * range-source (the players bring it) or the native module predates this.
   * {@link destroy} unregisters every name.
   *
   * @param options the streamed entries' options; `downloadMode` defaults to `'progressive'`
   */
  async registerRangeDataSource(name: string = RANGE_DATA_SOURCE_NAME, options: StreamingSessionOptions = {}): Promise<boolean> {
    this.ensureAlive();
    if (!this._nm.registerRangeDataSource) return false;
    const { downloadMode, ...rest } = options;
    const bundle = JSON.parse(serializeStreamOptions(rest, 'cache-first').streamOptionsJson!);
    if (rest.strategy === undefined) delete bundle.strategy;
    return this._nm.registerRangeDataSource(this._instanceId, name, downloadMode ?? 'progressive', JSON.stringify(bundle));
  }

  /** Undoes {@link registerRangeDataSource}. */
  async unregisterRangeDataSource(name: string = RANGE_DATA_SOURCE_NAME): Promise<void> {
    if (this._destroyed) return;
    await this._nm.unregisterRangeDataSource?.(this._instanceId, name);
  }

  /**
   * Open a fluent handle for the members of one composite entry ("one cache
   * entry per video"). Mirrors the web `cache.composite(parentCacheKey)` low-level
   * primitive and the Swift/Kotlin `composite(parentCacheKey:)` facades - segments,
   * manifests and keys are id-addressed sub-resources under a single parent
   * key. Binary `read`/`write` use the JSI zero-copy fast path on new arch with
   * a base64 bridge fallback on old arch.
   */
  composite(parentCacheKey: string): CompositeCache {
    this.ensureAlive();
    tryInstallJSI(this._nm, this._log);
    const nm = this._nm;
    const instanceId = this._instanceId;
    return {
      parentCacheKey,
      write: async (
        memberId: string,
        data: ArrayBuffer | Uint8Array,
        ttlSec: number = -1,
      ): Promise<void> => {
        const buf =
          data instanceof ArrayBuffer
            ? data
            : (data.buffer.slice(
                data.byteOffset,
                data.byteOffset + data.byteLength,
              ) as ArrayBuffer);
        const bridge = nm.compositeWriteMember
          ? (pk: string, id: string, b64: string, ttl: number) =>
              nm.compositeWriteMember!(instanceId, pk, id, b64, ttl)
          : undefined;
        await compositeWriteBytes(
          instanceId,
          parentCacheKey,
          memberId,
          buf,
          ttlSec,
          (bytes) => arrayBufferToBase64(bytes),
          bridge,
        );
      },
      read: async (memberId: string): Promise<ArrayBuffer | null> => {
        const bridge = nm.compositeReadMember
          ? (pk: string, id: string) =>
              nm.compositeReadMember!(instanceId, pk, id)
          : undefined;
        return compositeReadBytes(instanceId, parentCacheKey, memberId, bridge);
      },
      has: async (memberId: string): Promise<boolean> => {
        if (!nm.compositeHasMember) return false;
        return nm.compositeHasMember(instanceId, parentCacheKey, memberId);
      },
      list: async (): Promise<CompositeMemberInfo[]> => {
        if (!nm.compositeListMembers) return [];
        const members = (await nm.compositeListMembers(
          instanceId,
          parentCacheKey,
        )) as Omit<CompositeMemberInfo, 'size'>[];
        return members.map((m) => ({ ...m, size: m.length }));
      },
      evict: async (memberId: string): Promise<void> => {
        if (nm.compositeEvictMember) {
          await nm.compositeEvictMember(instanceId, parentCacheKey, memberId);
        }
      },

      // ── Layer-1 offset chunks ──────────────────────────────────────
      // Bytes cross the bridge base64-encoded (no JSI fast path yet - a
      // documented follow-up). For HLS/DASH prefer the members /
      // VideoMemberStore control-plane so bytes stay native-side.
      writeChunk: async (
        offset: number,
        data: ArrayBuffer | Uint8Array,
      ): Promise<void> => {
        if (!nm.compositeWriteChunk) return;
        const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
        await nm.compositeWriteChunk(
          instanceId,
          parentCacheKey,
          offset,
          arrayBufferToBase64(u8),
        );
      },
      readChunk: async (
        offset: number,
        length: number,
      ): Promise<ArrayBuffer | null> => {
        if (!nm.compositeReadChunk) return null;
        const b64 = await nm.compositeReadChunk(
          instanceId,
          parentCacheKey,
          offset,
          length,
        );
        if (!b64) return null;
        return base64ToArrayBuffer(b64);
      },
      ranges: async (): Promise<ByteRange[]> => {
        if (!nm.compositeGetRanges) return [];
        const flat = await nm.compositeGetRanges(instanceId, parentCacheKey);
        const out: ByteRange[] = [];
        for (let i = 0; i + 1 < flat.length; i += 2) {
          out.push({ fromBytes: flat[i], toBytes: flat[i + 1] });
        }
        return out;
      },
      evictChunk: async (offset: number, length: number): Promise<void> => {
        if (nm.compositeEvictChunk) {
          await nm.compositeEvictChunk(instanceId, parentCacheKey, offset, length);
        }
      },
    };
  }

  /**
   * The shared byte-range member-id convention used across every binding:
   * `"<url>#<start>-<end>"` (C++ `CompositeStore::byteRangeMemberId`). Pure,
   * deterministic JS - no native round-trip needed - so the id can be computed
   * before a member is written.
   */
  static byteRangeMemberId(url: string, start: number, end: number): string {
    return `${url}#${start}-${end}`;
  }

  /**
   * Build a stateful per-video member store ("one cache entry per video"),
   * the RN mirror of the C++/Swift/Kotlin `createVideoMemberStore`. One per
   * video: it captures the parent key from the first manifest/segment request
   * and serves / writes every other request as a member under a single
   * composite entry, so a section warmed by `get({range})` and a section
   * played by the player share storage and replay offline.
   *
   * **Signed URLs.** The native store owns the full signed-URL lifecycle
   * (reuse-until-expiry, sidecar persistence, one re-sign on a 401/403) and
   * calls back into JS for a fresh signature only when needed, via a bridge
   * round-trip. A `resolveSignedUrl` on `config` wins over the cache-level
   * resolver passed to `create`. Resolution is fully async on the JS side; the
   * native fetch thread parks until JS replies.
   *
   * **Release.** Call {@link VideoMemberStore.close} before disposing the
   * cache - the store borrows the cache's storage + HTTP client and holds a
   * native handle + a JS event subscription.
   */
  async createVideoMemberStore(
    config?: VideoMemberStoreConfig,
  ): Promise<VideoMemberStore> {
    this.ensureAlive();
    if (!this._nm.createVideoMemberStore) {
      throw new Error(
        'MediaCache.createVideoMemberStore: native module is too old (missing video member store support)',
      );
    }
    const resolver = config?.resolveSignedUrl ?? this._configResolver;
    const nativeConfig = serializeVideoMemberStoreConfig(config, !!resolver);
    const storeId = await this._nm.createVideoMemberStore(
      this._instanceId,
      nativeConfig,
    );
    return new VideoMemberStoreImpl(
      this._nm,
      this._instanceId,
      storeId,
      resolver,
    );
  }

  /**
   * Canonical (Phase 4) explicit-window adaptive warm on the **cache** - the
   * member store is implicit (created, used, and closed internally), matching
   * `cache.warmVideoSection(url, opts)` on the JS core and the other SDKs.
   * `store.warmSection(...)` stays available for callers who want to reuse a
   * member store across sections/renditions.
   */
  async warmVideoSection(
    url: string,
    options: WarmVideoSectionOptions = {},
  ): Promise<WarmVideoSectionResult> {
    this.ensureAlive();
    const { fromSeconds = -1, toSeconds = -1, bitrate = 'highest', format, ...request } =
      options;

    const kind =
      format ??
      (/\.m3u8(\?|#|$)/i.test(url)
        ? 'hls'
        : /\.mpd(\?|#|$)/i.test(url)
          ? 'dash'
          : undefined);
    if (!kind) {
      throw new Error(
        'MediaCache.warmVideoSection: expected an HLS/DASH manifest URL ' +
          '(.m3u8 / .mpd) or options.format. For a progressive video use ' +
          'prefetchStream().',
      );
    }

    // Derive a member-store config from the request options so the warmed
    // members obey the same TTL/tags/strategy/cacheKey rules as a get().
    const store = await this.createVideoMemberStore({
      strategy: request.strategy,
      ttl: request.ttl,
      cacheKey: request.cacheKey,
      headers: request.headers,
      tags: request.tags,
      pinned: request.pinned,
      priority: request.priority,
      version: request.version,
      ignoreServerHeaders: request.ignoreServerHeaders,
      includeQueryString: request.includeQueryString,
      retry: request.retry,
      timeouts: request.timeouts,
      resolveSignedUrl: request.resolveSignedUrl,
      format,
    });
    try {
      const r = await store.warmSection(url, fromSeconds, toSeconds, bitrate);
      return {
        parentCacheKey: request.cacheKey ?? url,
        format: kind,
        membersWarmed: r.membersWarmed,
        membersFailed: r.membersFailed,
      };
    } finally {
      await store.close();
    }
  }

  async invalidate(cacheKey: string, options?: { mode?: InvalidationMode }): Promise<void> {
    this.ensureAlive();
    await this._nm.invalidate(this._instanceId, cacheKey, options?.mode === 'soft');
  }

  /**
   * Fetch the latest version of a cached entry now: a conditional request
   * when it has an `ETag` or `Last-Modified`, a full download otherwise or
   * with `force`. A call for a key already downloading joins that download.
   *
   * Never rejects for an outcome: a failure before the new body arrives keeps
   * the cached copy and resolves `failed`. Video, composite, member and
   * partial entries resolve `unsupported` without a request.
   */
  async revalidate(cacheKey: string, options?: { force?: boolean }): Promise<RevalidateResult> {
    this.ensureAlive();
    const r = await this._nm.revalidate(this._instanceId, cacheKey, options?.force === true);
    switch (r.status) {
      case 'updated':
      case 'not-modified':
        return { status: r.status, cacheKey: r.cacheKey, entry: await this.getEntry(r.cacheKey) };
      case 'unsupported':
        return { status: 'unsupported', cacheKey: r.cacheKey, reason: r.reason ?? 'partial' };
      default:
        return {
          status: 'failed',
          cacheKey: r.cacheKey,
          error: new Error(r.error ?? 'revalidation failed'),
          ...(r.errorCode ? { errorCode: r.errorCode } : {}),
        };
    }
  }

  async release(cacheKey: string): Promise<void> {
    this._nm.releaseHeldBodies?.(this._instanceId, cacheKey);
  }

  async pin(cacheKey: string): Promise<void> {
    this.ensureAlive();
    return this._nm.pin(this._instanceId, cacheKey);
  }

  async unpin(cacheKey: string): Promise<void> {
    this.ensureAlive();
    return this._nm.unpin(this._instanceId, cacheKey);
  }

  /**
   * Flush coalesced index changes to the backing store now - the explicit
   * lifecycle durability point (index-persistence design §5.6). Call from an
   * AppState `background` handler; clean shutdown already flushes on
   * `destroy()`.
   */
  async flushIndex(): Promise<void> {
    this.ensureAlive();
    return this._nm.flushIndex(this._instanceId);
  }

  /**
   * Push a storage-pressure check (storage-pressure design §2.2). No-op
   * (resolves `0`) unless `config.storagePressure.enabled`.
   *
   * @param deviceFreeBytes free bytes on the volume holding the cache;
   *   omit (or pass a negative value) to let the native layer measure it.
   * @param signalled `true` when the host has its own authoritative
   *   low-storage signal - bypasses the configured `thresholdBytes` gate.
   * @returns bytes evicted.
   */
  async checkStoragePressure(
    deviceFreeBytes: number = -1,
    signalled: boolean = false,
  ): Promise<number> {
    this.ensureAlive();
    return this._nm.checkStoragePressure(this._instanceId, deviceFreeBytes, signalled);
  }

  /**
   * Invalidate known keys in one call, resolving how many of them had an
   * entry. One bridge crossing rather than one per key, and the index rows
   * drop together.
   */
  async invalidateMany(
    cacheKeys: string[],
    options?: { mode?: InvalidationMode },
  ): Promise<number> {
    this.ensureAlive();
    if (cacheKeys.length === 0) return 0;
    return this._nm.invalidateMany(this._instanceId, cacheKeys, options?.mode === 'soft');
  }

  async invalidateByTag(tag: string, options?: { mode?: InvalidationMode }): Promise<number> {
    this.ensureAlive();
    return this._nm.invalidateByTag(this._instanceId, tag, options?.mode === 'soft');
  }

  async clear(): Promise<void> {
    this.ensureAlive();
    await this._nm.clear(this._instanceId);
  }

  async stats(): Promise<CacheStats> {
    this.ensureAlive();
    return this._nm.stats(this._instanceId);
  }

  async metrics(): Promise<CacheMetrics> {
    this.ensureAlive();
    return this._nm.metrics(this._instanceId);
  }

  async resetMetrics(): Promise<void> {
    this.ensureAlive();
    await this._nm.resetMetrics(this._instanceId);
  }

  async listAll(): Promise<CacheEntry[]> {
    this.ensureAlive();
    return this._nm.listAll(this._instanceId);
  }

  async getEntry(cacheKey: string): Promise<CacheEntry | null> {
    this.ensureAlive();
    return this._nm.getEntry(this._instanceId, cacheKey);
  }

  /**
   * {@link getEntry}, answered synchronously.
   *
   * Reads the JSI index (`globalThis.__mc_index`) where it is installed - a
   * direct read of the C++ index. Otherwise, or if that read throws, makes a
   * blocking native call: the same entry, serialised, with the JS thread held
   * for the round trip. Never a silent `null` for want of JSI.
   */
  getEntrySync(cacheKey: string): CacheEntry | null {
    this.ensureAlive();
    const idx = (globalThis as { __mc_index?: IndexReader }).__mc_index;
    if (idx && typeof idx.get === 'function') {
      try {
        return idx.get(this._instanceId, cacheKey);
      } catch (error) {
        // Only the first is a warning: a torn-down host object fails every
        // read, and every one of them still gets its answer from the bridge.
        const record = { method: 'index.get', reason: 'jsi-read', error: asError(error) };
        if (this._indexReadFailed) this._log.debug(LogEvent.bridgeCallFailed, record);
        else this._log.warn(LogEvent.bridgeCallFailed, record);
        this._indexReadFailed = true;
      }
    }
    return JSON.parse(this._nm.getEntrySync(this._instanceId, cacheKey)) as CacheEntry | null;
  }

  /**
   * {@link getEntrySync} by URL, resolved to its key the way {@link cacheKey}
   * resolves it without options.
   */
  getMetadataSync(url: string): CacheEntry | null {
    return this.getEntrySync(this.cacheKey(url));
  }

  /**
   * What is known about this asset's failures, or `null` if nothing is.
   *
   * Suppression is invisible by construction - no request leaves, no server
   * answers - so this is how a UI explains itself. `suppressUntil` turns a dead
   * icon into "unavailable, retrying in 2 min". Accepts a URL or a cache key.
   */
  async getFailure(urlOrCacheKey: string): Promise<FailureRecord | null> {
    this.ensureAlive();
    return (await this._nm.getFailure(
      this._instanceId,
      urlOrCacheKey,
    )) as FailureRecord | null;
  }

  /**
   * Forget this asset's failures, so the next request goes to the network
   * whatever the window said. The escape hatch behind a "try again" button.
   *
   * Resolves `false` when there was no record.
   */
  async clearFailure(urlOrCacheKey: string): Promise<boolean> {
    this.ensureAlive();
    return this._nm.clearFailure(this._instanceId, urlOrCacheKey);
  }

  /** Forget every failure record. Resolves the number dropped. */
  async clearFailures(): Promise<number> {
    this.ensureAlive();
    return this._nm.clearFailures(this._instanceId);
  }

  async listChunks(cacheKey: string): Promise<CacheEntry[]> {
    this.ensureAlive();
    return this._nm.listChunks(this._instanceId, cacheKey);
  }

  /**
   * Change what unit an existing video evicts by.
   *
   * Resolves `false` when the entry cannot honour it: a video stored as one
   * whole file has no chunks to reclaim, so `'chunk'` eviction is refused
   * rather than recorded and never acted on. Decide the shape at stream time
   * if you need chunk eviction.
   */
  async setVideoEvictionMode(cacheKey: string, mode: VideoShape): Promise<boolean> {
    this.ensureAlive();
    return this._nm.setVideoEvictionMode(this._instanceId, cacheKey, mode);
  }

  /**
   * Reconcile the index against the files on disk, now.
   *
   * A manual call is stricter than the automatic passes: it drops rows whose
   * bytes are gone regardless of `removeOrphans`, because you asked for the
   * index to reflect reality. `removeOrphans` decides only whether files that
   * no entry claims are deleted too; omit it to inherit
   * `sync.removeOrphanedFiles` from the config.
   */
  async sync(options?: { removeOrphans?: boolean }): Promise<SyncResult> {
    this.ensureAlive();
    // The bridge has no `undefined`, so "inherit the config" travels as -1.
    const arg =
      options?.removeOrphans === undefined ? -1 : options.removeOrphans ? 1 : 0;
    return this._nm.sync(this._instanceId, arg);
  }

  /**
   * Stop the download for `cacheKey` outright. The transfer is aborted and its partial
   * bytes discarded even if other `get()` calls were sharing it, and those callers
   * get a cancelled result - this is an imperative statement about the download.
   * `handle.cancel()` is the one that expresses a single caller's waning interest
   * and leaves the download alone while others want it.
   */
  async cancelDownload(cacheKey: string): Promise<void> {
    this.ensureAlive();
    for (const handle of [...(this._liveHandles.get(cacheKey) ?? [])]) handle._markCancelled();
    await this._nm.cancelDownload(this._instanceId, cacheKey);
  }

  async cancelAllDownloads(): Promise<void> {
    this.ensureAlive();
    for (const live of [...this._liveHandles.values()]) {
      for (const handle of [...live]) handle._markCancelled();
    }
    await this._nm.cancelAllDownloads(this._instanceId);
  }

  async createVideoSource(cacheKey: string, url: string): Promise<VideoSource> {
    this.ensureAlive();
    const source = await this._nm.createVideoSource(this._instanceId, cacheKey, url);
    // `uri` goes to `<Video source={{ uri }} />`. ExoPlayer would take the bare
    // path, AVPlayer would not, and neither is worth the asymmetry.
    return { ...source, uri: toFileUri(source.uri) };
  }

  async createStreamingSession(
    cacheKey: string,
    url: string,
    options?: StreamingSessionOptions,
  ): Promise<StreamingSessionInfo> {
    this.ensureAlive();
    const downloadMode = options?.downloadMode ?? 'progressive';
    const downloadModeNum = downloadMode === 'full' ? 1 : 0;
    const strategy = options?.strategy === undefined ? undefined : strategyToWire(options.strategy);

    // Nothing beyond downloadMode and a bare strategy type → narrow path,
    // where an empty type means the cache-level strategy.
    const hasRichOpts =
      typeof strategy === 'object' ||
      (!!options && Object.keys(options).some((k) => k !== 'downloadMode' && k !== 'strategy'));
    if (!hasRichOpts) {
      const sessionId = await this._nm.createStreamingSession(
        this._instanceId, cacheKey, url, downloadModeNum, strategy ?? '',
      );
      return { sessionId, cacheKey };
    }

    // Full per-request option bundle → makes the streamed video a first-class
    // cache entry. Signed-URL resolution runs in JS (mirrors `get()`); the
    // resolved URL is passed to native.
    const { resolveSignedUrl, downloadMode: _dm, ...getOpts } = options!;
    let fetchUrl = url;
    const resolver = resolveSignedUrl ?? this._configResolver;
    if (resolver) {
      const resolved = await resolver(options!.cacheKey ?? cacheKey);
      if (resolved?.url) fetchUrl = resolved.url;
    }

    // An omitted strategy leaves the session on the cache-level one.
    const nativeOpts = serializeRequestOptions(getOpts as PutOptions);
    if (getOpts.prefetchBytes) nativeOpts.prefetchBytes = getOpts.prefetchBytes;
    if (getOpts.prefetchSeconds) nativeOpts.prefetchSeconds = getOpts.prefetchSeconds;
    if (getOpts.fetchAheadSeconds) nativeOpts.fetchAheadSeconds = getOpts.fetchAheadSeconds;
    // Each shape key is omitted when unset so native can tell "left alone"
    // from a deliberate 'whole' - the two reconcile differently against
    // chunk eviction.
    if (getOpts.videoStorageMode) nativeOpts.videoStorageMode = getOpts.videoStorageMode;
    if (getOpts.videoEvictionMode) nativeOpts.videoEvictionMode = getOpts.videoEvictionMode;
    if (getOpts.chunkSizeBytes) nativeOpts.chunkSizeBytes = getOpts.chunkSizeBytes;

    const sessionId = await this._nm.createStreamingSessionWithOptions(
      this._instanceId, cacheKey, fetchUrl, downloadModeNum, nativeOpts,
    );
    return { sessionId, cacheKey };
  }

  /**
   * `stream()` - the native counterpart of web `cache.stream()`. Creates a
   * streaming session (registering the video as a first-class cache entry and
   * auto-warming the head from `options.prefetchBytes`/`prefetchSeconds`) and
   * returns a {@link StreamHandle}. Equivalent to
   * {@link createStreamingSession} but returns the richer handle rather than a
   * raw `{ sessionId, cacheKey }`. For feed warming without keeping a session open,
   * prefer {@link prefetchStream}.
   *
   * Url-first, with the key from `options.cacheKey` - the same shape as
   * `get`, `prefetchStream` and the JS core's `cache.stream(url, options)`.
   * The key falls back exactly as {@link prefetchStream}'s does, so a stream
   * resumes from the head that call warmed.
   */
  async stream(url: string, options?: StreamingSessionOptions): Promise<StreamHandle> {
    const cacheKey = options?.cacheKey ?? url;
    const { sessionId } = await this.createStreamingSession(cacheKey, url, options);
    return {
      sessionId,
      cacheKey,
      getBufferedRanges: () => this.getBufferedRanges(cacheKey),
      getTotalSize: () => this.getTotalSize(cacheKey),
      requestRange: (start: number, end: number) => this.requestRange(sessionId, start, end),
      stopDownloads: () => this.sessionPlayerIdle(sessionId),
      destroy: () => this.destroyStreamingSession(sessionId),
    };
  }

  /**
   * Feed-style stream prefetch - the native analogue of web `cache.stream()`
   * called without attaching a player. Registers `cacheKey` as a first-class cache
   * entry (so the warmed bytes obey TTL/tags/eviction and the manifest is
   * written) and warms just its head - `options.prefetchBytes` (preferred) or
   * `options.prefetchSeconds` - then forgets it. No session is created/kept; a
   * later `createStreamingSession` for the same key resumes from the cached
   * head. Ideal for warming many near-viewport feed items cheaply.
   */
  // Url-first: `cacheKey` lives in options - parity with `cache.get`/`prefetch`
  // and the JS core `cache.prefetchStream(url, options)`. The key is derived
  // from `options.cacheKey` (falling back to the URL, as the native get() does).
  async prefetchStream(
    url: string,
    options?: StreamingSessionOptions,
  ): Promise<void> {
    this.ensureAlive();

    const cacheKey = options?.cacheKey ?? url;
    const { resolveSignedUrl, ...getOpts } = options ?? {};
    let fetchUrl = url;
    const resolver = resolveSignedUrl ?? this._configResolver;
    if (resolver) {
      const resolved = await resolver(cacheKey);
      if (resolved?.url) fetchUrl = resolved.url;
    }

    const nativeOpts = serializeRequestOptions(getOpts as PutOptions);
    if (getOpts.prefetchBytes) nativeOpts.prefetchBytes = getOpts.prefetchBytes;
    if (getOpts.prefetchSeconds) nativeOpts.prefetchSeconds = getOpts.prefetchSeconds;
    if (getOpts.fetchAheadSeconds) nativeOpts.fetchAheadSeconds = getOpts.fetchAheadSeconds;
    if (getOpts.videoStorageMode) nativeOpts.videoStorageMode = getOpts.videoStorageMode;
    if (getOpts.videoEvictionMode) nativeOpts.videoEvictionMode = getOpts.videoEvictionMode;
    if (getOpts.chunkSizeBytes) nativeOpts.chunkSizeBytes = getOpts.chunkSizeBytes;
    // Adaptive (HLS/DASH) URLs warm the rendition the player's ABR cap selects;
    // the native side parses it. No-op for progressive URLs.
    if (getOpts.bitrate) nativeOpts.bitrate = getOpts.bitrate;

    if (!this._nm.prefetchStream) {
      throw new Error(
        'prefetchStream is not available in this native module build; rebuild the app with the latest media-cache native module.',
      );
    }
    await this._nm.prefetchStream(
      this._instanceId,
      cacheKey,
      fetchUrl,
      getOpts.prefetchBytes ?? 0,
      getOpts.prefetchSeconds ?? 0,
      nativeOpts,
    );
  }

  async destroyStreamingSession(sessionId: number): Promise<void> {
    this.ensureAlive();
    await this._nm.destroyStreamingSession(this._instanceId, sessionId);
  }

  async getBufferedRanges(cacheKey: string): Promise<ByteRange[]> {
    this.ensureAlive();
    return this._nm.getBufferedRanges(this._instanceId, cacheKey);
  }

  async getTotalSize(cacheKey: string): Promise<number> {
    this.ensureAlive();
    return this._nm.getTotalSize(this._instanceId, cacheKey);
  }

  requestRange(sessionId: number, start: number, end: number): void {
    this.ensureAlive();
    this._nm.requestRange(this._instanceId, sessionId, start, end);
  }

  sessionPlayerIdle(sessionId: number): void {
    this.ensureAlive();
    this._nm.sessionPlayerIdle(this._instanceId, sessionId);
  }

  on(
    eventType: EventType,
    callback: (event: CacheEvent) => void,
    options?: SubscribeOptions,
  ): () => void {
    return this._subscribe(eventType, null, callback, options);
  }

  /**
   * Subscribe to one event type on one cache `cacheKey`.
   *
   * Parity with `eventEmitter().onForCacheKey` on Swift and Kotlin, and the reason
   * it matters is the producer gate rather than the delivery: the C++ core
   * checks `hasListenersFor(type, cacheKey)` before it computes an event at all, so
   * a cache-wide subscription satisfies that check for *every* key. One
   * `downloadProgress` subscriber used to make every concurrent download
   * produce and ship progress, all of it thrown away by the key filter on this
   * side. Scoped to a key, the other downloads do no work and cross no bridge.
   *
   * Falls back to a cache-wide native subscription plus the same JS-side key
   * filter when the native binary predates `onForCacheKey` - identical behaviour,
   * without the gate precision.
   */
  onForCacheKey(
    eventType: EventType,
    cacheKey: string,
    callback: (event: CacheEvent) => void,
    options?: SubscribeOptions,
  ): () => void {
    return this._subscribe(eventType, cacheKey, callback, options);
  }

  /**
   * Shared implementation of {@link on} and {@link onForCacheKey}. `cacheKey === null`
   * means "every key".
   */
  private _subscribe(
    eventType: EventType,
    cacheKey: string | null,
    callback: (event: CacheEvent) => void,
    options?: SubscribeOptions,
  ): () => void {
    this.ensureAlive();
    const typeNum = EVENT_TYPE_MAP[eventType];

    // Client-side throttle - same `everyMs` / `deltaPercent` / `deltaBytes`
    // OR-gate as `Handle.on`. Terminal events bypass throttling. No-op when
    // `options` is undefined (fast path returns the listener unchanged).
    const gated = makeThrottled(callback, options);

    let listenerId: number | undefined;
    const emitter = new NativeEventEmitter(this._nm as any);
    const sub = emitter.addListener('MediaCacheEvent', (data: any) => {
      // `MediaCacheEvent` is a single shared emitter, so this listener sees
      // every subscription's traffic no matter how narrowly it registered
      // natively. The key check is therefore required for correctness, not
      // just as a fallback for binaries without `onForCacheKey`.
      if (data.instanceId === this._instanceId &&
          data.type === typeNum &&
          (cacheKey === null || data.cacheKey === cacheKey)) {
        gated(toCacheEvent(eventType, data));
      }
    });

    // The native id only arrives a tick later, so a subscription that is
    // withdrawn before then has nothing to remove yet. Remember that it went
    // away and remove it on arrival, or the native listener outlives its
    // subscription - which for a gated event like `downloadProgress` means the
    // producer keeps emitting to nobody. Synchronous subscribe/unsubscribe
    // pairs are ordinary in React effects, so this is not a corner case.
    let unsubscribed = false;
    const registered =
      cacheKey !== null && this._nm.onForCacheKey
        ? this._nm.onForCacheKey(this._instanceId, typeNum, cacheKey)
        : this._nm.on(this._instanceId, typeNum);
    registered.then((id) => {
      listenerId = id;
      if (unsubscribed && !this._destroyed) {
        this._nm.removeListener(this._instanceId, id);
      }
    });

    // A keyless cache-level progress subscriber contributes a *global* cadence
    // floor across every key (design §10.8-A); a keyed one retunes only its own
    // key. No-op for non-progress types or when no `everyMs` was requested.
    const offCadence = this.registerCadence(eventType, cacheKey, options?.everyMs);

    return () => {
      unsubscribed = true;
      if (!this._destroyed && listenerId !== undefined) {
        this._nm.removeListener(this._instanceId, listenerId);
      }
      offCadence();
      sub.remove();
    };
  }

  /**
   * Promise-based companion to `on()`. Resolves with the next event of the
   * given type, or rejects if `signal` aborts or `timeoutMs` elapses.
   */
  async once(
    eventType: EventType,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<CacheEvent> {
    this.ensureAlive();
    const typeNum = EVENT_TYPE_MAP[eventType];
    const emitter = new NativeEventEmitter(this._nm as any);

    // Honour a pre-aborted signal before doing any async work.
    if (options?.signal?.aborted) {
      throw new Error('once() aborted');
    }

    // Install the JS listener FIRST so we can't miss an event emitted as soon
    // as the native subscription is registered.
    let resolveEvent!: (e: CacheEvent) => void;
    let rejectEvent!: (err: Error) => void;
    const eventPromise = new Promise<CacheEvent>((resolve, reject) => {
      resolveEvent = resolve;
      rejectEvent = reject;
    });
    const sub = emitter.addListener('MediaCacheEvent', (data: any) => {
      if (data.instanceId === this._instanceId && data.type === typeNum) {
        resolveEvent(toCacheEvent(eventType, data));
      }
    });

    // Await the native-side subscription so the caller is guaranteed to
    // receive events emitted after `await cache.once(...)` resumes its caller.
    let listenerId: number;
    try {
      listenerId = await this._nm.on(this._instanceId, typeNum);
    } catch (err) {
      sub.remove();
      throw err;
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => rejectEvent(new Error('once() aborted'));
    const cleanup = () => {
      if (timer !== undefined) clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onAbort);
      if (!this._destroyed) {
        this._nm.removeListener(this._instanceId, listenerId);
      }
      sub.remove();
    };

    options?.signal?.addEventListener('abort', onAbort, { once: true });
    if (options?.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(
        () => rejectEvent(new Error(`once("${eventType}") timed out after ${options.timeoutMs}ms`)),
        options.timeoutMs
      );
    }

    try {
      return await eventPromise;
    } finally {
      cleanup();
    }
  }
}

/** `[fromBytes,toBytes)` → native args; absent → `(-1, -1)`. */
function rangeArgs(range?: ByteRange): [number, number] {
  if (!range) return [-1, -1];
  return [range.fromBytes, range.toBytes];
}

/**
 * Concrete {@link VideoMemberStore} over the native handle + base64 bridge.
 *
 * The novel piece is the **native→JS signed-URL resolver round-trip**: when the
 * native store needs a fresh signature mid-fetch it emits a
 * `MediaCacheSignedUrlRequest` event (`{instanceId, storeId, requestId, cacheKey}`)
 * and parks its (background) fetch thread; this class runs the JS resolver and
 * replies via `resolveSignedUrlReply` / `resolveSignedUrlReplyError`, which
 * unparks native. The JS thread is never blocked, so there's no deadlock.
 */
class VideoMemberStoreImpl implements VideoMemberStore {
  private _nm: MediaCacheNativeModule;
  private _instanceId: number;
  private _storeId: number;
  private _closed = false;
  private _resolverSub?: { remove: () => void };

  constructor(
    nm: MediaCacheNativeModule,
    instanceId: number,
    storeId: number,
    resolver?: SignedUrlResolver,
  ) {
    this._nm = nm;
    this._instanceId = instanceId;
    this._storeId = storeId;
    if (resolver && nm.resolveSignedUrlReply) {
      this._installResolverBridge(resolver);
    }
  }

  private _installResolverBridge(resolver: SignedUrlResolver): void {
    const nm = this._nm;
    const instanceId = this._instanceId;
    const storeId = this._storeId;
    const emitter = new NativeEventEmitter(nm as any);
    this._resolverSub = emitter.addListener(
      'MediaCacheSignedUrlRequest',
      (data: any) => {
        if (data?.instanceId !== instanceId || data?.storeId !== storeId) {
          return;
        }
        const requestId: number = data.requestId;
        // Run the (possibly async) JS resolver, then unpark the native fetch
        // thread with the fresh signature - or an error so it can fail fast.
        Promise.resolve()
          .then(() => resolver(data.cacheKey))
          .then((result) => {
            nm.resolveSignedUrlReply?.(
              instanceId,
              requestId,
              result?.url ?? '',
              result?.expiresAt ?? -1,
            );
          })
          .catch((err) => {
            nm.resolveSignedUrlReplyError?.(
              instanceId,
              requestId,
              (err as Error)?.message ?? String(err),
            );
          });
      },
    );
  }

  private ensureAlive(): void {
    if (this._closed) {
      throw new Error('VideoMemberStore has been closed');
    }
  }

  async note(url: string, isManifest = false): Promise<void> {
    this.ensureAlive();
    await this._nm.videoMemberNote?.(
      this._instanceId,
      this._storeId,
      url,
      isManifest,
    );
  }

  async getParentCacheKey(): Promise<string> {
    this.ensureAlive();
    return (
      (await this._nm.videoMemberParentCacheKey?.(this._instanceId, this._storeId)) ??
      ''
    );
  }

  async memberId(url: string, range?: ByteRange): Promise<string> {
    this.ensureAlive();
    const [s, e] = rangeArgs(range);
    return (
      (await this._nm.videoMemberMemberId?.(
        this._instanceId,
        this._storeId,
        url,
        s,
        e,
      )) ?? ''
    );
  }

  async read(url: string, range?: ByteRange): Promise<ArrayBuffer | null> {
    this.ensureAlive();
    if (!this._nm.videoMemberRead) return null;
    const [s, e] = rangeArgs(range);
    const b64 = await this._nm.videoMemberRead(
      this._instanceId,
      this._storeId,
      url,
      s,
      e,
    );
    if (!b64) return null;
    return base64ToArrayBuffer(b64);
  }

  async write(
    url: string,
    data: ArrayBuffer | Uint8Array,
    kind: MemberKind = 'segment',
    range?: ByteRange,
  ): Promise<void> {
    this.ensureAlive();
    if (!this._nm.videoMemberWrite) return;
    const u8 =
      data instanceof Uint8Array ? data : new Uint8Array(data as ArrayBuffer);
    const [s, e] = rangeArgs(range);
    await this._nm.videoMemberWrite(
      this._instanceId,
      this._storeId,
      url,
      arrayBufferToBase64(u8),
      MEMBER_KIND_MAP[kind],
      s,
      e,
    );
  }

  async fetchThrough(
    url: string,
    kind: MemberKind = 'segment',
    range?: ByteRange,
  ): Promise<ArrayBuffer> {
    this.ensureAlive();
    if (!this._nm.videoMemberFetchThrough) {
      throw new Error(
        'VideoMemberStore.fetchThrough: native module is too old (missing video member store support)',
      );
    }
    const [s, e] = rangeArgs(range);
    const b64 = await this._nm.videoMemberFetchThrough(
      this._instanceId,
      this._storeId,
      url,
      MEMBER_KIND_MAP[kind],
      s,
      e,
    );
    return base64ToArrayBuffer(b64 ?? '');
  }

  async signUrl(url: string, forceRefresh = false): Promise<string> {
    this.ensureAlive();
    return (
      (await this._nm.videoMemberSignUrl?.(
        this._instanceId,
        this._storeId,
        url,
        forceRefresh,
      )) ?? url
    );
  }

  async invalidateSignedUrl(url: string): Promise<void> {
    this.ensureAlive();
    await this._nm.videoMemberInvalidateSignedUrl?.(
      this._instanceId,
      this._storeId,
      url,
    );
  }

  async warmSection(
    manifestUrl: string,
    fromSeconds = -1,
    toSeconds = -1,
    bitrate = 'highest',
  ): Promise<{ membersWarmed: number; membersFailed: number }> {
    this.ensureAlive();
    if (!this._nm.warmVideoSection) {
      throw new Error(
        'VideoMemberStore.warmSection: native module is too old (missing warmVideoSection support)',
      );
    }
    const { variantPreference, maxBitrate } = mapBitrate(bitrate);
    const r = await this._nm.warmVideoSection(
      this._instanceId,
      this._storeId,
      manifestUrl,
      fromSeconds,
      toSeconds,
      variantPreference,
      maxBitrate,
    );
    return {
      membersWarmed: r?.membersWarmed ?? 0,
      membersFailed: r?.membersFailed ?? 0,
    };
  }

  async close(): Promise<void> {
    if (this._closed) return;
    this._closed = true;
    this._resolverSub?.remove();
    this._resolverSub = undefined;
    await this._nm.destroyVideoMemberStore?.(this._instanceId, this._storeId);
  }
}
