/**
 * Adapts an {@link AdaptiveStreamHandle} (hls.js / dash.js) to the progressive
 * {@link StreamHandle} shape so `cache.stream()` can be a single format-aware
 * verb (the Tier-1 façade). HLS/DASH URLs route here; MP4/WebM keep the
 * RangeStore + MSE/SW path in `stream.ts`.
 *
 * The adapter also honours the shared prefetch/warm bundle: `prefetchSeconds`
 * warms a segment window of the selected `bitrate` rendition (via the same
 * `cache.get()` composite warm the offline path uses), so warmed bytes == played
 * bytes. `prefetchBytes` has no meaning for a segmented stream and is ignored.
 *
 * Progressive-only members of {@link StreamHandle} that have no adaptive analogue
 * are stubbed: `session` throws (adaptive players own their MSE buffers - use the
 * Tier-3 adapters for byte-level access), `serviceWorker` is `false`,
 * `getBufferedRanges()` returns `[]`, and `seekStart`/`seekComplete`/
 * `phaseChange`/`prefetchReady` never fire.
 */
import type {
  ByteRange,
  StreamEventMap,
  StreamHandle,
  StreamOptions,
  StreamSubscribeOptions,
  VideoShape,
} from "../types.js";
import { resolveCacheKey } from "../cache-key.js";
import { asError } from "../errors.js";
import { logOf } from "../logging/index.js";
import { makeCacheProgressThrottle } from "./cache-progress-cadence.js";
import {
  createAdaptiveStream,
  type AdaptiveFormat,
} from "./adaptive-player.js";
import type { StreamingSession } from "./streaming-cache.js";
import type { MediaCache } from "../media-cache.js";

/**
 * Build a {@link StreamHandle}-shaped façade over a cached adaptive (HLS/DASH)
 * player for `url`. `format` must already be resolved (sniffed or explicit).
 */
export function createAdaptiveStreamHandle(
  cache: MediaCache,
  url: string,
  format: AdaptiveFormat,
  options: StreamOptions = {},
): StreamHandle {
  const cacheKey = resolveCacheKey(url, options, cache._config);

  const adaptive = createAdaptiveStream({
    cache,
    url,
    format,
    cacheKey: cacheKey,
    bitrate: options.bitrate,
    strategy: options.strategy,
    hlsLib: options.hlsLib,
    dashLib: options.dashLib,
    onReady: options.onReady,
  });

  // `prefetchSeconds` warms a segment window of the chosen rendition up front so
  // playback replays from cache. `prefetchBytes` is progressive-only (ignored).
  let prefetched: Promise<void> = Promise.resolve();
  const prefetchSeconds = options.prefetchSeconds;
  if (typeof prefetchSeconds === "number" && prefetchSeconds > 0) {
    prefetched = cache
      .get(url, {
        composite: { bitrate: options.bitrate, format },
        range: { fromSeconds: 0, toSeconds: prefetchSeconds },
        strategy: options.strategy,
        headers: options.headers,
        signal: options.signal,
      })
      .then(() => undefined)
      .catch((err) => {
        logOf(cache).warn("video.prefetch_failed", {
          cacheKey: cacheKey,
          reason: "variant-warm",
          error: asError(err),
        });
      });
  }

  // Adaptive members are separate objects sized by the manifest, so the
  // storage shape is settled by the format rather than chosen by the caller.
  const videoStorageMode: VideoShape = "chunk";

  function on<K extends keyof StreamEventMap>(
    type: K,
    listener: (event: StreamEventMap[K]) => void,
    opts?: StreamSubscribeOptions,
  ): () => void {
    const emit = listener as (event: unknown) => void;
    switch (type) {
      case "cacheProgress": {
        // Parity with the progressive handle on both sides. The options go down
        // to the player, which retunes the producer off them - hls.js and
        // dash.js own the MSE buffers, but the cache still sees every segment,
        // so the producer is composite coverage as members land. They are also
        // applied again here, because the producer runs at the finest rate any
        // live subscriber asked for and this one may have asked for less.
        const wantsRanges = opts?.includeRanges !== false;
        const everyMs = opts?.everyMs ?? 0;
        const deliver = listener as unknown as (
          e: StreamEventMap["cacheProgress"],
        ) => void;
        const gated =
          everyMs > 0 ? makeCacheProgressThrottle(deliver, everyMs) : deliver;
        return adaptive.on(
          "cacheProgress",
          (e) =>
            gated({
              type: "cacheProgress",
              cachedBytes: e.cachedBytes,
              totalSize: e.totalSize,
              percent: e.percent,
              ranges: wantsRanges ? e.ranges : [],
            }),
          opts,
        );
      }
      case "complete":
        return adaptive.on("complete", () =>
          emit({ type: "complete", totalSize: adaptive.totalSize }),
        );
      case "error":
        return adaptive.on("error", (e) =>
          emit({ type: "error", error: e.error, phase: "mse" }),
        );
      case "timeupdate":
        return adaptive.on("timeupdate", (e) =>
          emit({
            type: "timeupdate",
            currentTime: e.currentTime,
            duration: e.duration,
            isPlaying: adaptive.playing,
          }),
        );
      case "playing":
        return adaptive.on("playing", () =>
          emit({
            type: "playing",
            currentTime: adaptive.currentTime,
            duration: adaptive.duration,
            isPlaying: true,
          }),
        );
      case "pause":
        return adaptive.on("pause", () =>
          emit({
            type: "pause",
            currentTime: adaptive.currentTime,
            duration: adaptive.duration,
            isPlaying: false,
          }),
        );
      case "ended":
        return adaptive.on("ended", () =>
          emit({
            type: "ended",
            currentTime: adaptive.currentTime,
            duration: adaptive.duration,
            isPlaying: false,
          }),
        );
      default:
        // seekStart / seekComplete / phaseChange / prefetchReady - no adaptive
        // analogue (the player owns its MSE feed). Never fires.
        return () => {};
    }
  }

  return {
    cacheKey,
    get src() {
      return url;
    },
    serviceWorker: false,
    videoStorageMode,
    get totalSize() {
      return adaptive.totalSize || null;
    },
    get session(): StreamingSession {
      throw new Error(
        "StreamHandle.session is unavailable for adaptive (HLS/DASH) streams - " +
          "hls.js / dash.js own their MSE buffers. Use handle.on('cacheProgress') " +
          "for progress, or the Tier-3 adapters (media-cache/hls|dash|shaka) for " +
          "byte-level control.",
      );
    },
    ready: Promise.resolve(),
    prefetched,
    getBufferedRanges(): Promise<ByteRange[]> {
      return adaptive.getBufferedRanges();
    },
    on,
    async attach(video: HTMLVideoElement) {
      await adaptive.attach(video);
      // Adaptive playback has no RangeStore-backed VideoSession to hand back.
      return null;
    },
    play() {
      return adaptive.play();
    },
    pause() {
      adaptive.pause();
    },
    seek(timeMs: number) {
      adaptive.seek(timeMs);
    },
    get playing() {
      return adaptive.playing;
    },
    get currentTime() {
      return adaptive.currentTime;
    },
    get duration() {
      return adaptive.duration;
    },
    async getTotalSize() {
      return adaptive.totalSize || 0;
    },
    async destroy() {
      adaptive.cancel();
    },
    cancel() {
      adaptive.cancel();
    },
    abort() {
      adaptive.cancel();
    },
  };
}
