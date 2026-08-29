/**
 * `cache.stream()` — the unified video-streaming verb.
 *
 * Registers a range manifest for the key, warms the head into the cache
 * (prefetch-only — it does NOT pull the whole file), and returns a
 * {@link StreamHandle}. SW-vs-MSE is just what you do with the handle:
 *
 *   - SW controls the page → bind `handle.src` to a plain `<video src>`; the
 *     Service Worker serves `Range` requests from the cache (serve-and-fill).
 *   - no SW → `handle.attach(videoEl)` feeds MSE from the same cache.
 *
 * This module's warm path is DOM-free (RangeStore + fetcher + mp4 parsing), so
 * it lives in core; `attach()` lazily imports the MSE session to keep the core
 * bundle free of DOM/MediaSource code.
 */

import type {
  ByteRange,
  MediaCache,
  StreamEventMap,
  StreamHandle,
  StreamOptions,
  VideoStorageMode,
} from "../types.js";
import { CacheEventEmitter } from "../event-emitter.js";
import { RangeStore } from "../range-store.js";
import {
  physicalStorageMode,
  resolveVideoShape,
  warnIfEvictionDowngraded,
} from "../video-shape.js";
import { resolveRetryOptions } from "../retry.js";
import { TeeBuffer } from "../tee-buffer.js";
import { resolveCacheKey } from "../cache-key.js";
import { buildStreamSrc } from "../stream-tags.js";
import { createStreamingSession } from "./streaming-cache.js";
import { makeCacheProgressThrottle } from "./cache-progress-cadence.js";
import type { VideoSession } from "./mse-session.js";
import type { PlaybackController } from "./playback-controller.js";
import { detectAdaptiveFormat } from "./adaptive-player.js";
import { createAdaptiveStreamHandle } from "./adaptive-stream-handle.js";
import { asError } from "../errors.js";
import { logOf } from "../logging/index.js";

/**
 * Build a {@link StreamHandle} for a video.
 *
 * `url` is the real (logical) stream URL for a regular video, or `null` for a
 * **URL-less** signed stream — in which case `options.cacheKey` +
 * `options.resolveSignedUrl` (or `cache._config.resolveSignedUrl`) drive
 * fetching and `handle.src` is synthesized. Used to back `cache.stream()`.
 */
export function createStream(
  cache: MediaCache,
  url: string | null,
  options: StreamOptions = {},
): StreamHandle {
  // Format-aware façade: adaptive (HLS/DASH) sources route to the cached
  // adaptive player (hls.js / dash.js) wrapped as a StreamHandle. Progressive
  // MP4/WebM keep the RangeStore + MSE/SW path below. Signed (URL-less) streams
  // stay progressive — the adaptive player needs a manifest URL.
  const adaptiveFormat = options.format ?? (url ? detectAdaptiveFormat(url) : null);
  if (adaptiveFormat && url) {
    return createAdaptiveStreamHandle(cache, url, adaptiveFormat, options);
  }

  const key = resolveCacheKey(url ?? "", options, cache._config);

  // Signed-URL resolver: per-call (`item` scope) wins over the cache-level
  // default (`cache` scope). Persisted scope lets a controlling SW route a
  // refresh to the matching tier.
  const resolveSignedUrl = options.resolveSignedUrl ?? cache._config?.resolveSignedUrl;
  const resolverScope: "item" | "cache" | undefined = options.resolveSignedUrl
    ? "item"
    : cache._config?.resolveSignedUrl
      ? "cache"
      : undefined;

  // Register a per-call (item-scoped) resolver so a controlling SW can refresh
  // it via the client round-trip bridge when it can't mint the URL itself.
  if (options.resolveSignedUrl) {
    cache._registerSignedUrlResolver(key, options.resolveSignedUrl);
  }

  // `handle.src` is the value bound to a plain `<video src>` on the SW path.
  // - regular video, URL-keyed → the URL itself (unchanged);
  // - regular video, custom cacheKey → URL + `?__mck=<key>` so the SW routes by
  //   key, not by URL;
  // - URL-less signed video → a synthetic same-origin `/__mc-stream?__mck=<key>`.
  // The real (volatile) signed URL never enters the DOM.
  const tagKey = options.cacheKey != null;
  const handleSrc = buildStreamSrc(url, key, tagKey);
  // Logical URL used for metadata/registration and the non-SW native fallback.
  // For URL-less streams there is no real URL; fall back to the synthetic src.
  const logicalUrl = url ?? handleSrc;

  // A session is long-lived, so a per-call level here traces one video for its
  // whole life rather than one request.
  const cacheLog = logOf(cache);
  const log = (options.logLevel === undefined ? cacheLog : cacheLog.at(options.logLevel)).child({
    cacheKey: key,
  });
  const shape = resolveVideoShape(cache._config, options);
  warnIfEvictionDowngraded(shape, log);
  const storage = cache._config?.storage ?? cache._storage;
  const mode: VideoStorageMode = physicalStorageMode(shape.storage, !!storage.writeAt);

  const fetcher = options.fetcher ?? cache._fetcher;
  const strategy = options.strategy ?? cache.defaultStrategy;
  // Per-request `retry` merged over the cache-level default — same resolution
  // as the `get()` pipeline, so streamed fetches honor the same policy.
  const retryOptions = resolveRetryOptions(options.retry, cache._config?.retry) ?? undefined;

  // Register the streamed resource as a first-class parent cache entry so it
  // obeys the same TTL / tags / pinned / eviction rules as a get() entry.
  cache._registerStream(key, logicalUrl, {
    ...options,
    videoEvictionMode: shape.eviction,
    videoStorageMode: shape.storage,
  });

  const tee = new TeeBuffer({ defaultCapacity: 2 * 1024 * 1024 });
  // Write through the cache's namespaced storage (config.storage), NOT the raw
  // user adapter: eviction, stats() and chunk deletes all operate on namespaced
  // keys, so raw-key writes would be invisible to the size budget and
  // undeletable by chunk eviction. The SW discovers the `${ns}::` prefix from
  // the on-disk manifest (see sw/handler.ts), so serve-and-fill still works.
  const rangeStore = new RangeStore(storage, tee, {
    mode,
    modeExplicit: shape.storageExplicit,
    segmentSize: shape.chunkSizeBytes,
  });

  // ── Handle-level event surface ──
  type Listener = (event: StreamEventMap[keyof StreamEventMap]) => void;
  const listeners = new Map<keyof StreamEventMap, Set<Listener>>();
  // Count of cacheProgress subscribers that opted into the merged range array.
  let cacheProgressRangeWanters = 0;
  // Subscription-driven producer cadence (design §10): the `everyMs` multiset
  // across live *throttled* `cacheProgress` subscribers, plus a count of
  // *unthrottled* ones. The warm head-fill and the attached MSE cache loop
  // throttle their emission to the finest (min) requested rate — but only while
  // every live observer opted into a rate. A single unthrottled subscriber
  // (`everyMs` 0/omitted) means "as fast as the source produces", so the gate
  // stays `0` (emit on every write / tick — the historical default). The
  // producer relaxes as observers leave.
  const cacheProgressEveryMs: number[] = [];
  let cacheProgressUnthrottled = 0;
  function resolveCacheProgressGateMs(): number {
    if (cacheProgressUnthrottled > 0) return 0;
    let min = Infinity;
    for (const v of cacheProgressEveryMs) if (v < min) min = v;
    return min === Infinity ? 0 : min;
  }
  function on<K extends keyof StreamEventMap>(
    type: K,
    listener: (event: StreamEventMap[K]) => void,
    opts?: import("../types.js").StreamSubscribeOptions,
  ): () => void {
    let set = listeners.get(type);
    if (!set) {
      set = new Set();
      listeners.set(type, set);
    }
    // Per-subscription consumer throttle for `cacheProgress` (mirrors
    // `makeThrottled` on `DownloadHandle.on`): the producer emits at the finest
    // rate any observer wants, but *this* listener still only sees its own
    // requested `everyMs`. Leading edge + the terminal 100% frame always pass.
    const everyMs = type === "cacheProgress" ? (opts?.everyMs ?? 0) : 0;
    const stored: Listener =
      everyMs > 0
        ? (makeCacheProgressThrottle(
            listener as (e: StreamEventMap["cacheProgress"]) => void,
            everyMs,
          ) as Listener)
        : (listener as Listener);
    set.add(stored);
    // `includeRanges` (default true) opt-in: track how many cacheProgress
    // subscribers want the merged range array so `emitProgress` can drop it
    // from the payload when nobody does (parity with the native gate).
    const wantsRanges = type === "cacheProgress" && opts?.includeRanges !== false;
    if (wantsRanges) cacheProgressRangeWanters++;
    if (type === "cacheProgress") {
      if (everyMs > 0) cacheProgressEveryMs.push(everyMs);
      else cacheProgressUnthrottled++;
      syncCacheProgressForwarder();
    }
    return () => {
      listeners.get(type)?.delete(stored);
      if (wantsRanges && cacheProgressRangeWanters > 0) cacheProgressRangeWanters--;
      if (type === "cacheProgress") {
        if (everyMs > 0) {
          const i = cacheProgressEveryMs.indexOf(everyMs);
          if (i >= 0) cacheProgressEveryMs.splice(i, 1);
        } else if (cacheProgressUnthrottled > 0) {
          cacheProgressUnthrottled--;
        }
        syncCacheProgressForwarder();
      }
    };
  }
  function emit<K extends keyof StreamEventMap>(
    type: K,
    event: StreamEventMap[K],
  ): void {
    const set = listeners.get(type);
    if (!set) return;
    for (const l of set) {
      try {
        (l as (e: StreamEventMap[K]) => void)(event);
      } catch (err) {
        log.error("listener.threw", { event: String(type), error: asError(err) });
      }
    }
  }
  // Warm head-fill producer-cadence anchor (design §10) — last wall-clock ms a
  // warm-path `cacheProgress` actually emitted.
  let warmLastCacheProgressEmitMs = 0;
  /**
   * Progress is expensive to compute (a walk of the buffered ranges), so it is
   * produced on demand only. Demand now comes from either surface: a handle
   * subscriber, or anyone who did `cache.on("cacheProgress")`.
   */
  function wantsProgress(): boolean {
    return (
      (listeners.get("cacheProgress")?.size ?? 0) > 0 ||
      emitter.hasListenersFor("cacheProgress", key)
    );
  }

  async function emitProgress(): Promise<void> {
    if (!wantsProgress()) return;
    // Subscription-driven cadence: skip the buffered-range walk when the finest
    // requested `everyMs` is coarser than the time since the last warm emit.
    // `0` (nobody asked) ⇒ emit on every write, the historical behaviour.
    const gateMs = resolveCacheProgressGateMs();
    if (gateMs > 0) {
      const now = Date.now();
      if (now - warmLastCacheProgressEmitMs < gateMs) return;
      warmLastCacheProgressEmitMs = now;
    }
    const ranges = await session.getBufferedRanges();
    const total = session.totalSize ?? 0;
    const cachedBytes = ranges.reduce((a, r) => a + (r.end - r.start), 0);
    const percent = total > 0 ? (cachedBytes / total) * 100 : 0;
    // Only attach the range array when a subscriber asked for it (includeRanges).
    // Stats-only consumers still get cachedBytes / percent.
    const payloadRanges = cacheProgressRangeWanters > 0 ? ranges : [];
    emit("cacheProgress", {
      type: "cacheProgress",
      cachedBytes,
      totalSize: total,
      percent,
      ranges: payloadRanges,
    });
    emitCacheLevelProgress(cachedBytes, total);
  }

  /**
   * The same progress, on the cache bus, for a listener that never touched the
   * streaming API. Cumulative rather than a delta precisely because this is
   * coalesced — a consumer that misses ticks still reads the right total.
   */
  function emitCacheLevelProgress(cachedBytes: number, total: number): void {
    emitter.emit({
      type: "cacheProgress",
      timestamp: Date.now(),
      key,
      url: logicalUrl,
      cachedBytes,
      totalBytes: total,
      percent: total > 0 ? cachedBytes / total : null,
    });
  }

  // The session's events belong to the cache that owns the video. This used to
  // be `new CacheEventEmitter()` — a throwaway nobody subscribed to, created
  // only to satisfy the parameter — which is why `cache.on(...)` never fired
  // for a video and `getMetrics()` counted a streamed byte as nothing at all.
  const emitter =
    (cache as { _emitter?: CacheEventEmitter })._emitter ?? new CacheEventEmitter();
  let chunkCounter = 0;
  const session = createStreamingSession(key, logicalUrl, rangeStore, fetcher, emitter, {
    log,
    probeSize: options.probeSize,
    prefetchWindowMs:
      options.fetchAheadSeconds != null
        ? options.fetchAheadSeconds * 1000
        : cache._config?.videoPrefetch?.fetchAheadSeconds != null
          ? cache._config.videoPrefetch.fetchAheadSeconds * 1000
          : undefined,
    headers: options.headers ?? cache._config?.headers,
    credentials: options.credentials ?? cache._config?.credentials,
    strategy,
    resolveSignedUrl,
    resolverScope,
    retryOptions,
    signal: options.signal,
    onRangeWritten(parentKey, start, end) {
      cache._registerVideoChunk(
        parentKey, logicalUrl, start, end, chunkCounter++, session.totalSize,
      );
      void emitProgress();
    },
  });

  // ── ready: probe only ──
  // requestRange(0,1) triggers probe(), which fetches the first chunk (+ eager
  // moov for non-faststart) and writes the manifest. After this the key is
  // serveable: the SW finds a manifest (serve-and-fill) and totalSize is known.
  // Cheap — it does NOT wait for the prefetch window.
  async function probeHead(): Promise<void> {
    try {
      await session.requestRange(0, 1);
    } catch (err) {
      log.error("video.session_failed", {
        reason: "head-probe",
        url: logicalUrl,
        error: asError(err),
      });
      emit("error", { type: "error", error: err as Error, phase: "cache" });
      throw err;
    }
  }

  // ── prefetched: optional background head warm ──
  // Fills ahead by bytes/seconds AFTER the probe. The full fetch otherwise
  // begins only on attach()/play (MSE) or the first Range: request (SW).
  // prefetchBytes wins over prefetchSeconds; with neither set this is a no-op
  // beyond the probe. Targets resolve exactly like the attached MSE session
  // (createVideoSession): per-session options beat the cache-level
  // `videoPrefetch` defaults, and a byte target wins over a seconds target.
  async function prefetchHead(): Promise<void> {
    await ready;
    const vpDefaults = cache._config?.videoPrefetch;
    const prefetchBytes = options.prefetchBytes ?? vpDefaults?.prefetchBytes;
    const prefetchSeconds =
      prefetchBytes != null
        ? undefined
        : (options.prefetchSeconds ?? vpDefaults?.prefetchSeconds);
    try {
      if (prefetchBytes != null && prefetchBytes > 0) {
        await session.requestRange(0, prefetchBytes);
      } else if (prefetchSeconds != null && prefetchSeconds > 0) {
        await session.requestForTime(0, prefetchSeconds * 1000);
      }
    } catch (err) {
      log.error("video.session_failed", {
        reason: "head-prefetch",
        url: logicalUrl,
        error: asError(err),
      });
      emit("error", { type: "error", error: err as Error, phase: "cache" });
      throw err;
    }
  }

  const ready = probeHead();
  const prefetched = prefetchHead();
  // Avoid unhandled rejections when the caller doesn't await these.
  ready.catch(() => {});
  prefetched.catch(() => {});

  let attached = false;
  let controller: PlaybackController | null = null;
  let attachedSession: VideoSession | null = null;
  let attachedVideo: HTMLVideoElement | null = null;
  const playbackCleanups: Array<() => void> = [];

  // Lazily forward the attached MSE session's `cacheProgress` onto the handle
  // only while a handle subscriber actually wants it. Without this, the
  // internal forwarder would keep the session computing buffered ranges every
  // cache-loop tick even when no consumer is listening. Other (low-frequency)
  // events are forwarded unconditionally in `attach()`.
  let vsCacheProgressUnsub: (() => void) | null = null;
  function syncCacheProgressForwarder(): void {
    const wanted = wantsProgress() && attachedSession != null;
    if (wanted && !vsCacheProgressUnsub) {
      vsCacheProgressUnsub = attachedSession!.on("cacheProgress", (e) => {
        emit("cacheProgress", e);
        emitCacheLevelProgress(e.cachedBytes, e.totalSize);
      });
    } else if (!wanted && vsCacheProgressUnsub) {
      vsCacheProgressUnsub();
      vsCacheProgressUnsub = null;
    }
  }

  // Mirror the bound element's transport events onto the handle so a single
  // `handle.on(...)` is a superset of the old `MsePlayer.on` — works on both
  // the MSE and SW/native paths since both end up with a real `<video>`.
  function wirePlaybackEvents(video: HTMLVideoElement): void {
    const emitTime = (type: StreamEventMap["timeupdate"]["type"]) => {
      const dur = video.duration;
      emit(type, {
        type,
        currentTime: video.currentTime || 0,
        duration: dur && !isNaN(dur) ? dur : 0,
        isPlaying: !video.paused && !video.ended,
      });
    };
    const wire = <K extends keyof HTMLMediaElementEventMap>(
      domType: K,
      handler: (ev: HTMLMediaElementEventMap[K]) => void,
    ) => {
      video.addEventListener(domType, handler as EventListener);
      playbackCleanups.push(() =>
        video.removeEventListener(domType, handler as EventListener),
      );
    };
    wire("timeupdate", () => {
      emitTime("timeupdate");
      // The forwarder is demand-driven, and the emitter has no way to announce
      // a new subscriber. Re-checking on the transport tick the element already
      // fires (~4 Hz, two map lookups) means a `cache.on("cacheProgress")`
      // registered after playback started still starts receiving, rather than
      // silently never working.
      syncCacheProgressForwarder();
    });
    wire("playing", () => emitTime("playing"));
    wire("pause", () => emitTime("pause"));
    wire("ended", () => emitTime("ended"));
    wire("loadedmetadata", () => emitTime("timeupdate"));
  }

  async function attach(
    video: HTMLVideoElement,
  ): Promise<VideoSession | null> {
    // Stop the head warm so warm + feed don't double-fetch the same ranges.
    session.abort();
    controller?.destroy();
    for (const c of playbackCleanups) c();
    playbackCleanups.length = 0;

    const { createPlaybackController } = await import("./playback-controller.js");

    attachedVideo = video;
    wirePlaybackEvents(video);

    if (!options.mimeType) {
      // No codec → can't drive MSE. Native/SW path: bind the element and let
      // the browser (or the controlling SW) serve `<video src>`. We still wire
      // a native controller so handle.play()/pause()/seek() work.
      attached = true;
      video.src = handleSrc;
      controller = createPlaybackController(video, {});
      return null;
    }

    attached = true;
    const { createVideoSession } = await import("./mse-session.js");
    const vs = createVideoSession(logicalUrl, {
      cache,
      fetcher: options.fetcher,
      mimeType: options.mimeType,
      cacheKey: key,
      strategy,
      headers: options.headers,
      credentials: options.credentials,
      retry: options.retry,
      signal: options.signal,
      resolveSignedUrl,
      resolverScope,
      chunkSize: options.chunkSize,
      feedInterval: options.feedInterval,
      cacheInterval: options.cacheInterval ?? cache._config?.cacheProgressIntervalMs,
      getCacheProgressGateMs: resolveCacheProgressGateMs,
      prefetchBytes: options.prefetchBytes,
      prefetchSeconds: options.prefetchSeconds,
      bufferAheadMs:
        options.fetchAheadSeconds != null ? options.fetchAheadSeconds * 1000 : undefined,
      downloadMode: options.downloadMode,
      pauseOnPause: options.pauseOnPause,
      videoStorageMode: mode,
      segmentSize: shape.chunkSizeBytes,
    });
    // Forward MSE session events onto the handle so `stream.on(...)` keeps
    // working through playback (the payloads are structurally identical).
    // Registered before attachTo()/startCaching() so no phase transition is
    // missed by a handle subscriber. `cacheProgress` is forwarded lazily (only
    // while a subscriber exists) via syncCacheProgressForwarder().
    attachedSession = vs;
    vs.on("complete", (e) => emit("complete", e));
    vs.on("error", (e) => emit("error", e));
    vs.on("seekStart", (e) => emit("seekStart", { type: "seekStart", timeMs: e.timeMs }));
    vs.on("seekComplete", (e) => emit("seekComplete", { type: "seekComplete", timeMs: e.timeMs }));
    vs.on("phaseChange", (e) => emit("phaseChange", { type: "phaseChange", from: e.from, to: e.to }));
    vs.on("prefetchReady", (e) =>
      emit("prefetchReady", { type: "prefetchReady", cachedBytes: e.cachedBytes, totalSize: e.totalSize }),
    );
    syncCacheProgressForwarder();

    await vs.attachTo(video);
    vs.startCaching();
    // Feed-aware seeking + stall recovery (the createMsePlayer robustness).
    controller = createPlaybackController(video, {
      session: vs,
      onError: (error, phase) =>
        emit("error", { type: "error", error, phase: phase as "cache" | "mse" | "feed" }),
    });
    return vs;
  }

  // Full teardown: abort fetches, destroy the attached MSE session, detach
  // playback listeners, and reset the bound element so it stops hitting the
  // network. Replaces the old `MsePlayer.destroy()`.
  function cancel(): void {
    if (!attached) session.abort();
    controller?.destroy();
    controller = null;
    for (const c of playbackCleanups) c();
    playbackCleanups.length = 0;
    vsCacheProgressUnsub?.();
    vsCacheProgressUnsub = null;
    attachedSession?.destroy();
    attachedSession = null;
    if (attachedVideo) {
      try {
        attachedVideo.pause();
        attachedVideo.removeAttribute("src");
        attachedVideo.load();
      } catch {
        /* element teardown best-effort */
      }
      attachedVideo = null;
    }
  }

  async function play(): Promise<void> {
    await controller?.play();
  }
  function pause(): void {
    controller?.pause();
  }
  function seek(timeMs: number): void {
    controller?.seek(timeMs);
  }

  return {
    key,
    src: handleSrc,
    serviceWorker: cache.isServiceWorkerControlled,
    videoStorageMode: rangeStore.effectiveMode === "sparse" ? "whole" : "chunk",
    get totalSize() {
      return session.totalSize;
    },
    session,
    ready,
    prefetched,
    getBufferedRanges(): Promise<ByteRange[]> {
      return session.getBufferedRanges();
    },
    on,
    attach,
    play,
    pause,
    seek,
    get playing() {
      return controller?.playing ?? false;
    },
    get currentTime() {
      return controller?.currentTime ?? 0;
    },
    get duration() {
      return controller?.duration ?? 0;
    },
    cancel,
    abort: cancel,
  };
}
