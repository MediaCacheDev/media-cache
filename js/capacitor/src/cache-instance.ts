/**
 * The bound cache handle every other binding already has.
 *
 * Capacitor used to hand the app the plugin's own `"cache-N"` map key and ask
 * it to thread that back through all ~55 cache-scoped methods. React Native
 * keeps the same identity in a private `_instanceId`, Flutter keeps a raw
 * native pointer in a private `_cachePtr`, and neither ever shows it. This
 * class closes that gap: `MediaCache.create(...)` resolves with a
 * {@link CacheInstance}, the id stays private, and the native plugins keep
 * their maps and their `"cache-N"` keys unchanged - the wire protocol is not
 * part of this.
 *
 * Two method shapes live here, deliberately:
 *
 *  - **The day-to-day surface is positional and unwrapped.** `get(url)`,
 *    `has(key)`, `invalidate(key)` - the same calls as the JS-core, Swift,
 *    Kotlin, Dart and React Native facades, returning the value rather than
 *    the bridge's `{ value }` / `{ count }` / `{ entries }` envelope. These
 *    are written out below, because a hand-written signature is where the
 *    documentation and the ergonomics live.
 *  - **The long tail keeps the bridge's shape**, minus the id: composite
 *    members, the video member store, streaming sessions.
 *    `cache.compositeHasMember({ parentKey, memberId })` is the plugin
 *    method with `cacheId` supplied for you. Those are not written out -
 *    they are typed by a mapping over {@link MediaCachePlugin} and served at
 *    runtime by a Proxy, so a method added to the plugin appears here with
 *    no second edit and cannot drift.
 */
import type { PluginListenerHandle } from '@capacitor/core';

import { attachBodyMethods } from './attach-body-methods';
import type {
  ByteRange,
  CacheEntry,
  CacheEvent,
  CachedMedia,
  EventType,
  FailureRecord,
  GetOptions,
  MediaCachePlugin,
  PrefetchItem,
  PutData,
  PutOptions,
  SignedUrlResolver,
  VideoCacheProgressEvent,
  VideoPlaybackEvent,
  VideoShape,
} from './definitions';
import { Handle } from './Handle';
import { asError, silentLog, type Log, type LogContext } from './logging';
import { LogEvent, type EmittableLevel } from './log-vocabulary';
import { NativeProgressCadence } from './progress-cadence';

// ── The pass-through half of the surface ─────────────────────────────────────

/**
 * A plugin method with the `cacheId` already supplied. The options argument
 * becomes optional when nothing required is left after the id is removed, so
 * `cache.clear()` and `cache.sync()` read the way they should.
 */
type BoundMethod<F> = F extends (options: infer O) => infer R
  ? O extends { cacheId: string }
    // eslint-disable-next-line @typescript-eslint/ban-types
    ? {} extends Omit<O, 'cacheId'>
      ? (options?: Omit<O, 'cacheId'>) => R
      : (options: Omit<O, 'cacheId'>) => R
    : never
  : never;

/**
 * Methods {@link CacheInstance} declares itself, in a friendlier shape than
 * the wire has. Listed rather than inferred: a name here that is never
 * implemented is a compile error, which is the point.
 */
type ExplicitMethod =
  | 'destroy'
  | 'get'
  | 'getLive'
  | 'put'
  | 'prefetch'
  | 'has'
  | 'getEntry'
  | 'getFailure'
  | 'clearFailure'
  | 'clearFailures'
  | 'invalidate'
  | 'invalidateMany'
  | 'invalidateByTag'
  | 'pin'
  | 'unpin'
  | 'release'
  | 'getTotalSize'
  | 'listAll'
  | 'listChunks'
  | 'setVideoEvictionMode'
  | 'getBufferedRanges'
  | 'cancelDownload'
  | 'cancelAllDownloads'
  | 'on';

/**
 * Plugin methods with no place on the public instance. `putFromPath` is the
 * file-install branch of {@link CacheInstance.put}, and `removeCacheListener`
 * is what the subscription returned by {@link CacheInstance.on} calls for you.
 * (`setProgressCadence` / `clearProgressCadence` drop out on their own - they
 * are optional members, so they never match {@link BoundMethod}.)
 */
type InternalMethod = 'putFromPath' | 'removeCacheListener';

/** Player control verbs: scoped to a `playerId`, not to a cache (see below). */
type PlayerMethod =
  | 'updatePlayerBounds'
  | 'playerPlay'
  | 'playerPause'
  | 'playerSeek'
  | 'playerSetFullscreen'
  | 'playerSetMuted'
  | 'playerSetVolume'
  | 'playerSetRate'
  | 'playerSetLoop'
  | 'destroyPlayer'
  | 'setPlayerTouchEnabled';

type PassThroughMethods = {
  [K in keyof MediaCachePlugin as BoundMethod<MediaCachePlugin[K]> extends never
    ? never
    : K extends ExplicitMethod | InternalMethod
      ? never
      : K]: BoundMethod<MediaCachePlugin[K]>;
};

/**
 * The player verbs take a `playerId` rather than a cache, but a player is
 * always created from one (`cache.createPlayer(...)`), and the plugin is a
 * singleton either way - so they ride along here instead of forcing a second
 * import. Most apps use `<media-cache-player>` and never call them.
 */
type PlayerControls = Pick<MediaCachePlugin, PlayerMethod>;

// eslint-disable-next-line @typescript-eslint/no-empty-interface
export interface CacheInstance extends PassThroughMethods, PlayerControls {}

/**
 * Property reads that must never be answered with a bridge call. `then` is the
 * dangerous one: a bare `await cache` would see a function there and hang
 * forever waiting for it to call back. The rest are duck-typing probes from
 * React, structured-clone paths and test matchers, which reach for properties
 * an object is not obliged to have.
 */
const PROBE_PROPS = new Set([
  'then',
  'catch',
  'finally',
  'toJSON',
  'asymmetricMatch',
  'nodeType',
  'tagName',
  '$$typeof',
]);

/** Cadence aggregation knows two producers; only downloads are retunable here. */
const PROGRESS_KIND_DOWNLOAD = 0;
const EVENT_TO_PROGRESS_KIND: Partial<Record<EventType, number>> = {
  downloadProgress: PROGRESS_KIND_DOWNLOAD,
};

/**
 * Mints the per-`getLive` identity that makes `handle.cancel()` subscriber-aware.
 * Module-scoped and monotonic across every instance: the native engine reads 0
 * as "no identity", and two caches never need to compare theirs.
 */
let liveRequestIdCounter = 0;

// ── Helpers shared by the orchestrated methods ───────────────────────────────

/**
 * Encode a `Uint8Array` as base64 without depending on `btoa` (which is
 * undefined under Node test harnesses) or Buffer (which doesn't exist in
 * the browser). Mirrors the helper used by the RN bridge / Flutter
 * channel - same wire shape ends up at the native plugin in all three
 * runtimes.
 */
function bytesToBase64(bytes: Uint8Array): string {
  // Prefer Node's `Buffer` when present (test runners under jsdom +
  // Vitest expose it on `globalThis`) - saves the chunked
  // `String.fromCharCode` dance below. We dodge the typed-`Buffer`
  // import to keep `@types/node` out of the public Capacitor surface.
  const g = globalThis as { Buffer?: { from(b: Uint8Array): { toString(enc: string): string } } };
  if (typeof g.Buffer !== 'undefined') {
    return g.Buffer.from(bytes).toString('base64');
  }
  let binary = '';
  // Chunked to dodge the "Maximum call stack size exceeded" trap that
  // hits `String.fromCharCode(...largeArray)` on big payloads (~125 KB).
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(
      null,
      bytes.subarray(i, i + chunk) as unknown as number[],
    );
  }
  return (globalThis as { btoa(s: string): string }).btoa(binary);
}

/**
 * Strip the `file://` URI scheme from a path. Capacitor's
 * `Filesystem.getUri()` returns `file:///absolute/path`, but the native
 * side wants the plain absolute path (`std::filesystem` and `java.io.File`
 * both reject the scheme). Idempotent for already-clean paths.
 */
function stripFileUriScheme(p: string): string {
  if (p.startsWith('file:///')) return p.slice('file://'.length);
  if (p.startsWith('file://')) return p.slice('file://'.length);
  if (p.startsWith('file:/')) return p.slice('file:'.length);
  return p;
}

function isForbiddenError(err: unknown): boolean {
  const msg = (err as Error)?.message ?? String(err ?? '');
  return /\b403\b|forbidden/i.test(msg);
}

async function callResolver(
  resolver: SignedUrlResolver,
  key: string,
): Promise<{ url?: string } | null> {
  const raw = await resolver(key);
  if (!raw) return null;
  if (typeof raw === 'string') return { url: raw };
  return raw;
}

/**
 * Merge a prefetch batch's `shared` options with one item's `options`: shallow,
 * item-wins per field - except `tags`, which are UNIONED (deduped) so a shared
 * batch tag survives alongside per-item tags. `priority` defaults to `'low'`
 * when neither layer set it. Mirrors the JS-core / C++ / Swift / Kotlin / RN /
 * Flutter merge so every platform warms with identical semantics.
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
  merged.priority = merged.priority ?? 'low';
  return merged;
}

// ── The instance ─────────────────────────────────────────────────────────────

/** What {@link MediaCache.create} knows and the instance needs to keep. */
export interface CacheInstanceInit {
  plugin: MediaCachePlugin;
  /** The plugin's map key. Private from here on. */
  cacheId: string;
  log: Log;
  /** Config-level resolver; a JS function, so it never crossed the bridge. */
  resolveSignedUrl?: SignedUrlResolver;
  /** Whether the native side was told to forward its log records to us. */
  forwardLogs?: boolean;
}

/** Detaches one {@link CacheInstance.on} subscription. Idempotent. */
export interface CacheSubscription {
  remove(): Promise<void>;
}

export class CacheInstance {
  private _plugin: MediaCachePlugin;
  private _cacheId: string;
  private _log: Log;
  private _resolver?: SignedUrlResolver;
  /** Lazily created: a cache nobody subscribes to pays nothing. */
  private _cadence?: NativeProgressCadence;
  private _logSubscription?: Promise<PluginListenerHandle>;
  /** Handles still loading, by key, so {@link cancelDownload} can settle them. */
  private _liveHandles = new Map<string, Set<Handle>>();

  constructor(init: CacheInstanceInit) {
    this._plugin = init.plugin;
    this._cacheId = init.cacheId;
    this._log = init.log;
    this._resolver = init.resolveSignedUrl;
    if (init.forwardLogs) void this._subscribeToNativeLogs();

    // Returning a Proxy from the constructor is what serves the long-tail
    // methods: `new CacheInstance(...)` and `instanceof` still behave, and the
    // declared methods below win because the trap defers to the target first.
    // (Hence `_underscore` fields rather than `#private` ones - `#x` on a
    // Proxy receiver throws.)
    return new Proxy(this, {
      get(target, prop, receiver) {
        if (typeof prop !== 'string' || prop in target) {
          return Reflect.get(target, prop, receiver);
        }
        if (PROBE_PROPS.has(prop)) return undefined;
        return (options?: Record<string, unknown>) =>
          (target._plugin as unknown as Record<string, (o: unknown) => unknown>)[prop]({
            ...options,
            cacheId: target._cacheId,
          });
      },
    });
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────

  /**
   * Release this cache's native resources. The instance is spent afterwards -
   * create another rather than reusing it.
   */
  async destroy(): Promise<void> {
    this._resolver = undefined;
    this._cadence = undefined;
    try {
      await this._plugin.destroy({ cacheId: this._cacheId });
    } catch (error) {
      // The cache is gone from this side either way, but a native teardown
      // that failed is what a later "why are these files still here"
      // investigation needs to find.
      this._log.error(LogEvent.bridgeCallFailed, {
        method: 'destroy',
        error: asError(error),
      });
      throw error;
    } finally {
      // Last, so anything the teardown logs still has a route.
      void (await this._logSubscription)?.remove();
      this._logSubscription = undefined;
      this._log = silentLog;
    }
  }

  // ── Read / write ───────────────────────────────────────────────────────

  /**
   * Resolve a cached `src` for `url`, fetching and storing it if needed, plus
   * the `data()` / `text()` / `json()` body readers. Resolves `null` on a
   * `cache-only` miss or a fetch the cache could not complete.
   *
   * A signed-URL resolver - per request, or from the config - runs here in JS
   * (a function cannot cross the bridge) and, on a miss that looks like an
   * expired signature, is given one more go before the result is believed.
   */
  get(url: string, options: GetOptions = {}): Promise<CachedMedia | null> {
    return this._get(url, options);
  }

  /**
   * Awaitable + observable {@link Handle} for an in-flight request. Mirrors
   * `cache.get(...)` returning a Handle on Swift / Kotlin / RN / JS, under a
   * different name so Capacitor's idiomatic `Promise<CachedMedia | null>`
   * `get(...)` keeps its shape.
   *
   * Per-key event filtering happens JS-side for now: Capacitor's `addListener`
   * fans out cache-level events and the {@link Handle} filters by `key`. Once
   * the C++ engine's `onForKey` index is wired through the Capacitor bridge
   * (parity with Swift's `eventEmitter().onForKey`), this upgrades
   * transparently.
   *
   * Returns synchronously - the fetch and the per-key subscription are kicked
   * off as background promises and observed through `handle.state` /
   * `handle.on(...)` / `handle.onChange(...)`.
   */
  getLive(url: string, options: GetOptions = {}): Handle {
    const subscribe = (
      eventType: EventType,
      cb: (event: CacheEvent) => void,
    ): Promise<PluginListenerHandle> => {
      // 1) Register a JS-side listener bound to this cache. Filter out events
      //    from siblings that share the bridge channel (e.g. mounted
      //    simultaneously) so the Handle's per-key matcher only ever sees its
      //    own cache's events.
      // 2) Tell the native side to start emitting this `eventType`. The pair is
      //    undone in the returned `PluginListenerHandle.remove` so
      //    unsubscribers don't leave dangling native registrations.
      const onPromise = this._plugin.on({ cacheId: this._cacheId, eventType });
      const listenerHandlePromise = this._plugin.addListener('MediaCacheEvent', (event) => {
        if (event.cacheId && event.cacheId !== this._cacheId) return;
        if (event.type !== eventType) return;
        cb(event);
      });

      return Promise.all([listenerHandlePromise, onPromise]).then(
        ([listenerHandle, onResult]) => ({
          remove: async () => {
            await listenerHandle.remove();
            await this._plugin.removeCacheListener({
              cacheId: this._cacheId,
              listenerId: onResult.listenerId,
            });
          },
        }),
      );
    };

    // Resolve the cache key synchronously where we can - explicit `cacheKey`
    // wins, otherwise the URL is used as-is. Query-string stripping still
    // happens on the native side at fetch time, so a mismatch here only affects
    // per-key event filtering for the rare `includeQueryString: false` case.
    // Callers who need precise filtering should pass an explicit `cacheKey`.
    const key = options.cacheKey ?? url;
    // Identity for this one fetch, so `handle.cancel()` can say "*this* caller is
    // done" rather than "stop this key". Several handles on the same key share one
    // download in the native engine; without an id the first cancel would abort it
    // for all of them and discard the bytes.
    const requestId = ++liveRequestIdCounter;
    const promise = this._get(url, options, requestId);

    const handle = new Handle({
      plugin: this._plugin,
      cacheId: this._cacheId,
      url,
      key,
      options,
      promise,
      requestId,
      subscribe,
      registerCadence: (eventType, everyMs) =>
        this._registerCadence(eventType, key, everyMs),
      log: this._log,
    });

    let live = this._liveHandles.get(key);
    if (!live) this._liveHandles.set(key, (live = new Set()));
    live.add(handle);
    const forget = () => {
      live.delete(handle);
      if (live.size === 0 && this._liveHandles.get(key) === live) this._liveHandles.delete(key);
    };
    promise.then(forget, forget);
    return handle;
  }

  /**
   * Stop the download for `key`, whoever is waiting on it: the transfer is
   * aborted, its partial bytes discarded, and every `getLive()` handle sharing
   * it reports `cancelled`. `handle.cancel()` is the form that withdraws only
   * its own caller and leaves the download to the others.
   */
  async cancelDownload(options: { key: string }): Promise<void> {
    for (const handle of [...(this._liveHandles.get(options.key) ?? [])]) handle._markCancelled();
    await this._plugin.cancelDownload({ cacheId: this._cacheId, key: options.key });
  }

  /** {@link cancelDownload} for every download running or queued. */
  async cancelAllDownloads(): Promise<void> {
    for (const live of [...this._liveHandles.values()]) {
      for (const handle of [...live]) handle._markCancelled();
    }
    await this._plugin.cancelAllDownloads({ cacheId: this._cacheId });
  }

  /**
   * Insert or replace an entry from caller-provided bytes. `url` may be `null`
   * for a URL-less entry, in which case `options.cacheKey` is REQUIRED and the
   * entry is non-refetchable on TTL expiry. Resolves the cache key written.
   *
   * `data` is either bytes (base64-encoded here, because Capacitor's JSON codec
   * cannot carry a typed array) or `{ path, move? }` to install a file that is
   * already on disk - the bytes never cross the bridge in that case. The file
   * form is native-only; web throws `UnsupportedError`.
   */
  async put(url: string | null, data: PutData, options: PutOptions = {}): Promise<string> {
    const hasUrl = typeof url === 'string' && url.length > 0;
    const hasCacheKey =
      typeof options.cacheKey === 'string' && options.cacheKey.length > 0;
    if (!hasUrl && !hasCacheKey) {
      throw new Error('put: cacheKey is required when url is null');
    }

    // File-install dispatch: the native side renames or copies the file
    // directly.
    if (
      data !== null &&
      typeof data === 'object' &&
      !(data instanceof ArrayBuffer) &&
      !ArrayBuffer.isView(data) &&
      typeof (data as { path?: unknown }).path === 'string'
    ) {
      const filePut = data as { path: string; move?: boolean };
      // `Filesystem.getUri()` and `expo-file-system` both return `file:///...`
      // URIs, but the native side wants a plain absolute path. Idempotent, so
      // callers can pass either shape.
      const res = await this._plugin.putFromPath({
        cacheId: this._cacheId,
        url,
        srcPath: stripFileUriScheme(filePut.path),
        move: filePut.move === true,
        options,
      });
      return res.key;
    }

    const bytes = data as ArrayBuffer | Uint8Array | string;
    const res = await this._plugin.put({
      cacheId: this._cacheId,
      url,
      data:
        typeof bytes === 'string'
          ? bytes
          : bytesToBase64(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)),
      options,
    });
    return res.key;
  }

  /**
   * Warm one or more entries ahead of first use - the cross-platform file
   * prefetch verb. Runs entirely here: it merges shared+item options and loops
   * `get(...)` fire-and-forget, so it behaves identically on web and on device.
   * Resolves once every request has been *enqueued* (never rejects per URL);
   * warming an already-fresh entry is a cheap no-op. Requests default to
   * `priority: 'low'` unless an item/shared option overrides.
   *
   * Three call forms:
   *  - `string` - a single URL (`sharedOptions` are that URL's own, so a
   *    `cacheKey` is allowed here).
   *  - `string[]` - many URLs sharing one option set.
   *  - `PrefetchItem[]` - per-URL options; item wins over shared (tags union),
   *    a shared `cacheKey` is ignored (would collide across URLs; dev-mode warn).
   */
  async prefetch(
    input: string | string[] | PrefetchItem[],
    sharedOptions: GetOptions = {},
  ): Promise<void> {
    // Normalize the three call forms to one per-URL entry list.
    let items: PrefetchItem[];
    let shared = sharedOptions;
    if (typeof input === 'string') {
      // Single URL: `sharedOptions` are *this URL's* options (cacheKey allowed).
      items = [{ url: input, options: shared }];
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
    // been enqueued.
    await Promise.allSettled(
      items.map((item) => this.get(item.url, mergePrefetchOptions(shared, item.options))),
    );
  }

  // ── Lookup ─────────────────────────────────────────────────────────────

  /**
   * Is there an entry for this URL or cache key? Accepts either - it is tried
   * as a key first, then resolved as a URL.
   *
   * Existence only: an expired entry answers `true`, and so does a video with a
   * single byte range cached.
   */
  async has(urlOrKey: string): Promise<boolean> {
    const res = await this._plugin.has({ cacheId: this._cacheId, key: urlOrKey });
    return res.value;
  }

  getEntry(key: string): Promise<CacheEntry | null> {
    return this._plugin.getEntry({ cacheId: this._cacheId, key });
  }

  /** Every entry, newest first. */
  async listAll(): Promise<CacheEntry[]> {
    const res = await this._plugin.listAll({ cacheId: this._cacheId });
    return res.entries;
  }

  /** The stored byte ranges of a chunked (video) entry. */
  async listChunks(key: string): Promise<CacheEntry[]> {
    const res = await this._plugin.listChunks({ cacheId: this._cacheId, key });
    return res.entries;
  }

  /** Bytes on disk for `key`, summed across its chunks. */
  async getTotalSize(key: string): Promise<number> {
    const res = await this._plugin.getTotalSize({ cacheId: this._cacheId, key });
    return res.size;
  }

  /** Cached byte ranges for a streamed entry, for drawing a buffer bar. */
  async getBufferedRanges(key: string): Promise<ByteRange[]> {
    const res = await this._plugin.getBufferedRanges({ cacheId: this._cacheId, key });
    return res.ranges;
  }

  // ── Negative cache ─────────────────────────────────────────────────────

  /** What is known about this asset's failures, or `null` if nothing is. */
  async getFailure(urlOrKey: string): Promise<FailureRecord | null> {
    const res = await this._plugin.getFailure({ cacheId: this._cacheId, urlOrKey });
    return res.record;
  }

  /** Forget this asset's failures. `false` when there was no record. */
  async clearFailure(urlOrKey: string): Promise<boolean> {
    const res = await this._plugin.clearFailure({ cacheId: this._cacheId, urlOrKey });
    return res.cleared;
  }

  /** Forget every failure record; resolves how many were dropped. */
  async clearFailures(): Promise<number> {
    const res = await this._plugin.clearFailures({ cacheId: this._cacheId });
    return res.count;
  }

  // ── Invalidation / pinning ─────────────────────────────────────────────

  invalidate(key: string): Promise<void> {
    return this._plugin.invalidate({ cacheId: this._cacheId, key });
  }

  /**
   * Invalidate known keys in one call; resolves how many of them had an entry.
   * One bridge crossing rather than one per key.
   */
  async invalidateMany(keys: string[]): Promise<number> {
    if (keys.length === 0) return 0;
    const res = await this._plugin.invalidateMany({ cacheId: this._cacheId, keys });
    return res.count;
  }

  /** Invalidate every entry carrying `tag`; resolves how many were dropped. */
  async invalidateByTag(tag: string): Promise<number> {
    const res = await this._plugin.invalidateByTag({ cacheId: this._cacheId, tag });
    return res.count;
  }

  pin(key: string): Promise<void> {
    return this._plugin.pin({ cacheId: this._cacheId, key });
  }

  unpin(key: string): Promise<void> {
    return this._plugin.unpin({ cacheId: this._cacheId, key });
  }

  /**
   * Release the local resources backing `key`'s resolved `src`.
   *
   * **Web-only effect.** Without a Service Worker, `get()` materialises cached
   * bytes into a `blob:` URL that pins the payload in memory until revoked;
   * this revokes every blob URL minted for the key. With a SW, and on
   * iOS/Android, it is a no-op - safe to call unconditionally.
   */
  release(key: string): Promise<void> {
    return this._plugin.release({ cacheId: this._cacheId, key });
  }

  /**
   * Change what eviction reclaims for an existing video. Resolves `false` when
   * the entry is missing or already stored whole - the bytes are laid out at
   * the first write and never migrated, so a whole-stored video has no chunks
   * to reclaim.
   */
  async setVideoEvictionMode(key: string, mode: VideoShape): Promise<boolean> {
    const res = await this._plugin.setVideoEvictionMode({
      cacheId: this._cacheId,
      key,
      mode,
    });
    return res.value;
  }

  // ── Events ─────────────────────────────────────────────────────────────

  /**
   * Subscribe to one cache event type. Both halves of the old dance - the
   * native-side filter (`on`) and the broadcast listener
   * (`addListener('MediaCacheEvent')`) - are set up here and scoped to this
   * cache, so a listener no longer has to compare `event.cacheId` by hand.
   *
   * `everyMs` (optional) makes this a **cache-level producer-cadence**
   * subscriber: it contributes a *global* floor across every key for the finest
   * requested interval - the keyless analogue of `handle.on(type, …,
   * { everyMs })` and a mirror of RN's `MediaCache.on(type, cb, { everyMs })`.
   * Only meaningful for progress types; ignored otherwise, and a no-op on
   * native builds without `setProgressCadence`.
   *
   * Detach with the returned subscription, or with {@link off}.
   */
  async on(
    eventType: EventType,
    listener: (event: CacheEvent) => void,
    options: { everyMs?: number } = {},
  ): Promise<CacheSubscription> {
    // Broadcast handler first, native filter second: the filter is what makes
    // the core emit at all, so nothing can slip through the gap. If the filter
    // fails to register, the handler is taken back off rather than left
    // dangling on the bridge channel.
    const broadcast = await this._plugin.addListener('MediaCacheEvent', (event) => {
      if (event.cacheId && event.cacheId !== this._cacheId) return;
      if (event.type !== eventType) return;
      listener(event);
    });
    let registration: { listenerId: string };
    try {
      registration = await this._plugin.on({ cacheId: this._cacheId, eventType });
    } catch (error) {
      await broadcast.remove().catch(() => {});
      throw error;
    }

    // `everyMs` cannot cross the native bridge as a producer knob, so the
    // aggregation lives here in JS and pushes resolved diffs via
    // `setProgressCadence`. Tied to this subscription, so removing it relaxes
    // the floor it asked for.
    const relax =
      options.everyMs && options.everyMs > 0
        ? this._registerCadence(eventType, null, options.everyMs)
        : undefined;

    let removed = false;
    return {
      remove: async () => {
        if (removed) return;
        removed = true;
        relax?.();
        await broadcast.remove();
        await this._plugin.removeCacheListener({
          cacheId: this._cacheId,
          listenerId: registration.listenerId,
        });
      },
    };
  }

  /** Detach a subscription from {@link on}. Same as `subscription.remove()`. */
  off(subscription: CacheSubscription): Promise<void> {
    return subscription.remove();
  }

  /**
   * The two player event channels, which are scoped to a `playerId` rather
   * than to a cache - so unlike {@link on}, the listener checks
   * `event.playerId` itself, exactly as `<media-cache-player>` does.
   *
   * The cache-event channel is deliberately not reachable here:
   * `MediaCacheEvent` is a cross-cache broadcast that {@link on} narrows for
   * you.
   */
  addListener(
    eventName: 'videoPlaybackEvent',
    listenerFunc: (event: VideoPlaybackEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'videoCacheProgress',
    listenerFunc: (event: VideoCacheProgressEvent) => void,
  ): Promise<PluginListenerHandle>;
  addListener(
    eventName: 'videoPlaybackEvent' | 'videoCacheProgress',
    listenerFunc: (event: never) => void,
  ): Promise<PluginListenerHandle> {
    return this._plugin.addListener(
      eventName as 'videoPlaybackEvent',
      listenerFunc as (event: VideoPlaybackEvent) => void,
    );
  }

  // ── Internals ──────────────────────────────────────────────────────────

  /**
   * {@link get}, plus the `requestId` that {@link getLive} needs so its handle
   * can cancel its own fetch without stopping the siblings sharing it.
   */
  private async _get(
    url: string,
    options: GetOptions,
    requestId?: number,
  ): Promise<CachedMedia | null> {
    const resolver: SignedUrlResolver | undefined =
      options.resolveSignedUrl ?? this._resolver;

    const cacheKey = options.cacheKey ?? url;
    let fetchUrl = url;

    if (resolver) {
      const resolved = await callResolver(resolver, cacheKey);
      if (resolved?.url) fetchUrl = resolved.url;
    }

    // Strip the function before crossing the bridge - it cannot be serialized.
    const { resolveSignedUrl: _stripped, ...safeOpts } = options;

    const nativeOpts: GetOptions = { ...safeOpts };
    if (resolver && !nativeOpts.cacheKey) nativeOpts.cacheKey = cacheKey;

    let result = await this._getOnce(fetchUrl, nativeOpts, resolver, requestId);
    const canRetry = resolver && (options.strategy ?? 'cache-first') !== 'cache-only';
    if (result == null && canRetry) {
      const retry = await callResolver(resolver!, cacheKey);
      if (retry?.url && retry.url !== fetchUrl) {
        result = await this._getOnce(retry.url, nativeOpts, resolver, requestId);
      }
    }
    return result;
  }

  /** One `get` attempt, normalising the native "empty placeholder" to `null`. */
  private async _getOnce(
    url: string,
    options: GetOptions,
    resolver: SignedUrlResolver | undefined,
    requestId?: number,
  ): Promise<CachedMedia | null> {
    try {
      const raw = await this._plugin.get({
        cacheId: this._cacheId,
        url,
        options,
        // Survives the signed-URL retry on purpose: a re-resolved URL is the
        // same caller having another go, so it keeps its identity.
        ...(requestId ? { requestId } : {}),
      });
      // Native plugins (Android/iOS) resolve with an empty placeholder
      // (`{ src: '', key: '', sizeBytes: 0, fromCache: false }`) when the
      // underlying `cache.get()` returned null (e.g. network/403). Normalize
      // that to an actual `null` so the retry path can kick in.
      if (!raw || !raw.key) return null;
      return attachBodyMethods(raw);
    } catch (e) {
      if (resolver && isForbiddenError(e)) return null;
      throw e;
    }
  }

  /**
   * Register a subscriber's requested producer cadence for `eventType` on
   * `key`. No-op for non-progress event types or a non-positive `everyMs`.
   * `key === null` registers a global (keyless) floor.
   */
  private _registerCadence(
    eventType: EventType,
    key: string | null,
    everyMs: number | undefined,
  ): () => void {
    const kind = EVENT_TO_PROGRESS_KIND[eventType];
    if (kind === undefined) return () => {};
    if (!this._cadence) {
      const cacheId = this._cacheId;
      const plugin = this._plugin;
      this._cadence = new NativeProgressCadence(
        (k, evKey, intervalMs) => {
          const fn = plugin.setProgressCadence;
          // Fire-and-forget. Older native builds without the method reject -
          // swallow so the per-subscriber JS throttle still applies.
          if (typeof fn === 'function') {
            void fn({ cacheId, kind: k, key: evKey, intervalMs, minBytes: -1 }).catch(() => {});
          }
        },
        (k, evKey) => {
          const fn = plugin.clearProgressCadence;
          if (typeof fn === 'function') {
            void fn({ cacheId, kind: k, key: evKey }).catch(() => {});
          }
        },
      );
    }
    return this._cadence.register(kind, key, everyMs);
  }

  /**
   * Routes records emitted below JavaScript - by the Kotlin/Swift SDK and the
   * C++ core under it - into this cache's logger, so an app installs one sink
   * and sees the whole stack rather than only its WebView third.
   *
   * They arrive already levelled and already redacted by the side that emitted
   * them, and asynchronously: a record can land slightly after the JS line that
   * caused it. Each carries a `thread` field for untangling that.
   */
  private async _subscribeToNativeLogs(): Promise<void> {
    const handle = this._plugin.addListener(
      'MediaCacheLogEvent',
      (record: { cacheId?: string; level?: string; event?: string; context?: LogContext }) => {
        // The native plugins tag forwarded records with their own map key, not
        // with the name this cache logs under - so the routing filter is the
        // one place the handle is still the right thing to compare.
        if (record?.cacheId !== this._cacheId) return;
        const level = record.level as EmittableLevel | undefined;
        if (!level || !record.event) return;
        this._log.deliver(level, record.event, record.context);
      },
    );
    this._logSubscription = handle;
    try {
      await handle;
    } catch (error) {
      // Web has no native records to forward, and an older native plugin has no
      // such event - neither is a failure, but the host should know why its sink
      // is only seeing half the stack.
      this._log.debug(LogEvent.configOptionDowngraded, {
        field: 'logger',
        reason: 'native-log-channel-unavailable',
        error: asError(error),
      });
    }
  }
}
