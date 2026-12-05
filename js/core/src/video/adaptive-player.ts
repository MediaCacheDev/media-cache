/**
 * Adaptive (HLS / DASH) cached playback for the web.
 *
 * Bridges an app-provided (or lazily imported) `hls.js` / `dash.js` player to a
 * `MediaCache` instance so every manifest, playlist and segment request is
 * served-and-filled through the cache - one composite entry per video (the same
 * `VideoMemberStore` the native players use).
 *
 * The returned {@link AdaptiveStreamHandle} intentionally mirrors the subset of
 * the progressive `StreamHandle` surface the framework web players already use
 * (`on` / `attach` / `play` / `pause` / `seek` / `getBufferedRanges` / `cancel`),
 * so `<StreamingVideo>` (React Native web) and the Capacitor `createPlayer`
 * web path can route HLS/DASH URLs through here with a single branch and keep
 * the rest of their wiring unchanged.
 *
 * `hls.js` / `dashjs` are **optional** - they are only needed when an adaptive
 * URL is actually played. When absent, HLS falls back to native playback on
 * Safari (uncached) and otherwise throws a descriptive error; DASH throws.
 */
import type {
  ByteRange,
  StrategyOption,
  StreamSubscribeOptions,
} from "../types.js";
import { createCacheProgressCadence } from "./cache-progress-cadence.js";
import { createHlsCacheLoader } from "../hls/hls-cache-loader.js";
import { attachDashCacheInterceptor } from "../dash/dash-cache-interceptor.js";
import { parseBitrate, type BitratePreference } from "./manifest-plan.js";
import { asError } from "../errors.js";
import { logOf } from "../logging/index.js";
import { detectAdaptiveFormat, type AdaptiveFormat } from "./adaptive-format.js";
import type { MediaCache } from "../media-cache.js";

// Re-exported from here for compatibility: this was their home before the
// sniffer was split out so non-playback callers could ask without pulling in
// hls.js/dash.js wiring.
export { detectAdaptiveFormat, type AdaptiveFormat };



export interface AdaptiveStreamConfig {
  /** MediaCache instance whose storage + fetcher back the stream. */
  cache: MediaCache;
  /** Manifest URL (`.m3u8` for HLS, `.mpd` for DASH). */
  url: string;
  /** Stable cache key for the composite entry. Defaults to the URL. */
  cacheKey?: string;
  /**
   * Explicit format. When omitted it is sniffed from the URL extension - pass
   * this for signed / extensionless manifest URLs.
   */
  format?: AdaptiveFormat;
  /** Cache strategy forwarded to the loader / interceptor. */
  strategy?: StrategyOption;
  /** Play as soon as the media is attached. */
  autoplay?: boolean;
  /** Extra options forwarded to every cache request (headers, tags, ttl, …). */
  cacheOptions?: Record<string, unknown>;
  /**
   * Rendition / bitrate cap. Same string forms as {@link index!StreamOptions.bitrate}:
   * `"highest"` (default) / `"lowest"` / `"auto"`, or a bits/sec cap such as
   * `"2500000"` / `"2500k"` / `"2.5M"`. Applied to hls.js `autoLevelCapping` /
   * dash.js `maxBitrate`.
   */
  bitrate?: string;
  /**
   * Inject the `hls.js` constructor directly to skip the dynamic import (useful
   * when the app already bundles it or wants a specific build).
   */
  hlsLib?: unknown;
  /** Inject the `dashjs` module directly to skip the dynamic import. */
  dashLib?: unknown;
  /**
   * Escape hatch: called with the constructed library instance (hls.js `Hls` or
   * dash.js `MediaPlayer`) once it exists, so advanced per-player configuration
   * (DRM/EME, subtitle tracks, custom ABR, low-latency) stays reachable without
   * leaving the wrapper. Also available afterwards via {@link
   * AdaptiveStreamHandle.player}.
   */
  onReady?: (player: unknown) => void;
}

export interface AdaptiveEventMap {
  timeupdate: { currentTime: number; duration: number };
  playing: void;
  pause: void;
  ended: void;
  complete: void;
  error: { error: Error };
  /**
   * The cache's coverage of the composite as members land. `totalSize` and
   * `percent` are always 0 - a manifest never states byte lengths, and the
   * native core reports the same for a composite parent.
   */
  cacheProgress: {
    cachedBytes: number;
    totalSize: number;
    percent: number;
    ranges: ByteRange[];
  };
}

export interface AdaptiveStreamHandle {
  readonly cacheKey: string;
  readonly format: AdaptiveFormat;
  readonly totalSize: number;
  readonly playing: boolean;
  readonly currentTime: number;
  readonly duration: number;
  /**
   * The constructed library instance (hls.js `Hls` or dash.js `MediaPlayer`),
   * or `null` before {@link attach} (or on the native-HLS Safari fallback).
   * Escape hatch for advanced per-player configuration.
   */
  readonly player: unknown;
  on<K extends keyof AdaptiveEventMap>(
    type: K,
    listener: (event: AdaptiveEventMap[K]) => void,
    /** `cacheProgress` only: `everyMs` retunes the producer, `includeRanges` the payload. */
    opts?: StreamSubscribeOptions,
  ): () => void;
  /** Wire the adaptive player to `video` (lazily loads hls.js / dashjs). */
  attach(video: HTMLVideoElement): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  /** Seek the bound element to `timeMs`. */
  seek(timeMs: number): void;
  getBufferedRanges(): Promise<ByteRange[]>;
  /** Tear down: destroy the adaptive player, detach the cache, reset the element. */
  cancel(): void;
}



/** Index of the lowest-bitrate level (fallback so playback never stalls). */
function lowestLevelIndex(levels: Array<{ bitrate?: number }>): number {
  let lo = 0;
  for (let i = 1; i < levels.length; i++) {
    if ((levels[i]?.bitrate ?? Infinity) < (levels[lo]?.bitrate ?? Infinity)) lo = i;
  }
  return lo;
}

/**
 * Apply a {@link BitratePreference} to an hls.js instance via `autoLevelCapping`
 * (an index into `instance.levels`). No-op for `highest`. Requires levels to be
 * known (call on `MANIFEST_PARSED`).
 */
function applyHlsCap(instance: any, pref: BitratePreference): void {
  if (pref.kind === "highest") return;
  const levels: Array<{ bitrate?: number }> = instance.levels ?? [];
  if (levels.length === 0) return;
  if (pref.kind === "lowest") {
    instance.autoLevelCapping = lowestLevelIndex(levels);
    return;
  }
  // cap: highest level at or below the cap, else the lowest (never stall).
  let pick = -1;
  let best = -1;
  for (let i = 0; i < levels.length; i++) {
    const b = levels[i]?.bitrate ?? 0;
    if (b <= pref.bps && b > best) {
      best = b;
      pick = i;
    }
  }
  instance.autoLevelCapping = pick === -1 ? lowestLevelIndex(levels) : pick;
}

/**
 * Apply a {@link BitratePreference} to a dash.js MediaPlayer via
 * `settings.streaming.abr.maxBitrate.video` (in **kbps**). `highest` is a
 * no-op.
 */
function applyDashCap(player: any, pref: BitratePreference): void {
  if (pref.kind === "highest") return;

  // A numeric cap is an absolute kbps figure, so it can be set before the
  // manifest is even fetched.
  if (pref.kind === "cap") {
    player.updateSettings({
      streaming: {
        abr: { maxBitrate: { video: Math.max(1, Math.floor(pref.bps / 1000)) } },
      },
    });
    return;
  }

  // `lowest` cannot, because which bitrate is lowest is a property of the
  // manifest, which has not been fetched yet.
  //
  // Not expressible as `maxBitrate: 1` either: a cap is a filter, and dash.js
  // answers a filter that excludes every representation by disregarding it and
  // choosing its default - the *highest* rendition, the exact opposite of what
  // was asked for. `initialBitrate` is a target rather than a filter, and its
  // "nothing qualifies" case resolves downwards to the lowest representation,
  // which is the behaviour wanted. Turning off `autoSwitchBitrate` then keeps
  // ABR from climbing off it on the next estimate.
  player.updateSettings({
    streaming: {
      abr: {
        initialBitrate: { video: 1 },
        autoSwitchBitrate: { video: false },
      },
    },
  });
}

/**
 * Import an optional peer dependency by name without a bundler statically
 * resolving (and thus hard-requiring) it. Uses the host's native dynamic
 * `import()` via an indirect call so the specifier stays opaque to
 * webpack / Metro / Vite; a missing module rejects at runtime and is
 * surfaced as a descriptive error by the caller.
 */
async function importOptional(specifier: string): Promise<Record<string, unknown>> {
  const nativeImport = new Function(
    "s",
    "return import(s);",
  ) as (s: string) => Promise<Record<string, unknown>>;
  return nativeImport(specifier);
}

type Listener = (event: unknown) => void;

/**
 * Create a cached adaptive-playback handle for an HLS or DASH manifest URL.
 * The player library is bound to the `<video>` element on {@link
 * AdaptiveStreamHandle.attach}.
 */
export function createAdaptiveStream(
  config: AdaptiveStreamConfig,
): AdaptiveStreamHandle {
  const format = config.format ?? detectAdaptiveFormat(config.url);
  if (format !== "hls" && format !== "dash") {
    throw new Error(
      `createAdaptiveStream: could not determine adaptive format for "${config.url}". ` +
        `Pass an explicit \`format\` of "hls" or "dash".`,
    );
  }
  const cacheKey = config.cacheKey ?? config.url;
  const pref = parseBitrate(config.bitrate);
  // Thread an explicit cacheKey into the loader/interceptor so the composite
  // parent identity is `cacheKey` (distinct manifest URLs can share one video entry);
  // the URL is still used for fetches. Omit when no custom key was given so the
  // store keeps deriving the parent from the manifest URL (legacy).
  const cacheOptions = config.cacheKey
    ? { ...(config.cacheOptions ?? {}), cacheKey: config.cacheKey }
    : config.cacheOptions;

  const log = logOf(config.cache).child({ cacheKey: config.cacheKey ?? config.url });
  const listeners = new Map<keyof AdaptiveEventMap, Set<Listener>>();
  // Producer cadence for `cacheProgress`, fed by the subscriptions themselves
  // (design §10). Deliberately not on the cache bus: `event-emitter.ts` records
  // why - the gate is subscription-driven, so a bus subscriber would resolve to
  // "every write" and pay a coverage read per segment.
  const progressCadence = createCacheProgressCadence();
  // Resolved lazily: the composite parent identity is the member store's to
  // decide (it derives one from the manifest URL when no `cacheKey` was given),
  // so coverage is read through the getter the store hands back rather than a
  // parent key guessed here.
  let readCoverage: (() => Promise<ByteRange[]>) | null = null;

  /**
   * Adaptive `cacheProgress`: bytes and coverage, no total.
   *
   * `totalSize` stays 0, which is not a shortfall on this platform - the native
   * core reports the same for a composite parent, because a manifest gives
   * segment counts and durations and never byte lengths, and under ABR the set
   * of variants is not even fixed. `percent` follows `totalSize` for the same
   * reason it does in the C++ core: it is only meaningful against a total.
   * A consumer wanting a completion figure has `duration` and the buffered
   * ranges, which are in time, where the manifest does have the answer.
   */
  async function emitProgress(): Promise<void> {
    // Both gates precede the coverage read, which is the variable-cost part.
    if (!progressCadence.hasSubscribers() || !readCoverage) return;
    if (!progressCadence.shouldEmitNow()) return;
    let ranges: ByteRange[];
    try {
      ranges = await readCoverage();
    } catch (err) {
      // Coverage is an optimisation for a progress bar; a failed read must not
      // take playback down with it.
      log.warn("storage.corrupt", {
        reason: "composite-coverage-unreadable",
        error: asError(err),
        message: "skipping one cacheProgress frame",
      });
      return;
    }
    const cachedBytes = ranges.reduce((a, r) => a + (r.toBytes - r.fromBytes), 0);
    emit("cacheProgress", {
      cachedBytes,
      totalSize: 0,
      percent: 0,
      ranges: progressCadence.wantsRanges() ? ranges : [],
    });
  }

  function onMemberWritten(coverage: () => Promise<ByteRange[]>): void {
    readCoverage = coverage;
    void emitProgress();
  }

  function emit<K extends keyof AdaptiveEventMap>(
    type: K,
    event: AdaptiveEventMap[K],
  ): void {
    const set = listeners.get(type);
    if (!set) return;
    for (const fn of [...set]) {
      try {
        fn(event);
      } catch (err) {
        log.error("listener.threw", { event: String(type), error: asError(err) });
      }
    }
  }

  let video: HTMLVideoElement | null = null;
  let hls: { destroy?: () => void } | null = null;
  let dashPlayer: { destroy?: () => void } | null = null;
  let dashDetach: (() => void) | null = null;
  const domHandlers: Array<[string, EventListener]> = [];

  function wireDomEvents(el: HTMLVideoElement): void {
    const onTime: EventListener = () =>
      emit("timeupdate", {
        currentTime: el.currentTime || 0,
        duration: isFinite(el.duration) ? el.duration : 0,
      });
    const onPlaying: EventListener = () => emit("playing", undefined);
    const onPause: EventListener = () => emit("pause", undefined);
    const onEnded: EventListener = () => {
      emit("ended", undefined);
      emit("complete", undefined);
    };
    const onError: EventListener = () =>
      emit("error", { error: new Error("video element playback error") });

    const pairs: Array<[string, EventListener]> = [
      ["timeupdate", onTime],
      ["playing", onPlaying],
      ["pause", onPause],
      ["ended", onEnded],
      ["error", onError],
    ];
    for (const [name, fn] of pairs) {
      el.addEventListener(name, fn);
      domHandlers.push([name, fn]);
    }
  }

  async function attachHls(el: HTMLVideoElement): Promise<void> {
    let Hls: any = config.hlsLib;
    if (!Hls) {
      try {
        const mod = await importOptional("hls.js");
        Hls = (mod as { default?: unknown }).default ?? mod;
      } catch {
        Hls = null;
      }
    }

    if (Hls && typeof Hls.isSupported === "function" && Hls.isSupported()) {
      const instance = new Hls({
        loader: createHlsCacheLoader({
          cache: config.cache,
          strategy: config.strategy,
          cacheOptions,
          onMemberWritten,
        }),
      });
      hls = instance;
      if (Hls.Events?.ERROR) {
        instance.on(Hls.Events.ERROR, (_evt: unknown, data: any) => {
          if (data?.fatal) {
            emit("error", {
              error: new Error(data?.details ?? "hls.js fatal error"),
            });
          }
        });
      }
      // Apply the bitrate cap once levels are known (bitrate is per-level).
      if (pref.kind !== "highest" && Hls.Events?.MANIFEST_PARSED) {
        instance.on(Hls.Events.MANIFEST_PARSED, () => {
          try {
            applyHlsCap(instance, pref);
          } catch (err) {
            log.warn("config.option_downgraded", {
              field: "maxBitrate",
              reason: "hls.js-rejected-cap",
              error: asError(err),
              message: "playback continues without a bitrate cap",
            });
          }
        });
      }
      config.onReady?.(instance);
      instance.loadSource(config.url);
      instance.attachMedia(el);
      return;
    }

    // No hls.js: Safari can play HLS natively (but without cache interception).
    if (el.canPlayType("application/vnd.apple.mpegurl")) {
      // The consequence is easy to miss: playback works, and nothing is cached.
      log.warn("config.option_downgraded", {
        field: "hls",
        reason: "hls.js-not-installed",
        message:
          "falling back to native HLS, which bypasses the cache entirely - install hls.js to route HLS through it",
      });
      el.src = config.url;
      return;
    }

    throw new Error(
      "HLS playback requires hls.js. Pass it as `hlsLib` (React Native: " +
            "`<AdaptiveLibsProvider>`). Installing it is not enough in a " +
            "browser bundle - the fallback import uses a bare specifier, " +
            "which nothing resolves at runtime.",
    );
  }

  async function attachDash(el: HTMLVideoElement): Promise<void> {
    let dashjs: any = config.dashLib;
    if (!dashjs) {
      try {
        const mod = await importOptional("dashjs");
        dashjs = (mod as { default?: unknown }).default ?? mod;
      } catch {
        throw new Error(
          "DASH playback requires dashjs. Pass it as `dashLib` (React Native: " +
            "`<AdaptiveLibsProvider>`). Installing it is not enough in a " +
            "browser bundle - the fallback import uses a bare specifier, " +
            "which nothing resolves at runtime.",
        );
      }
    }

    const player = dashjs.MediaPlayer().create();
    dashPlayer = player;
    dashDetach = attachDashCacheInterceptor(player, config.cache, {
      strategy: config.strategy,
      cacheOptions,
      onMemberWritten,
    });
    if (pref.kind !== "highest") {
      try {
        applyDashCap(player, pref);
      } catch (err) {
        log.warn("config.option_downgraded", {
          field: "maxBitrate",
          reason: "dash.js-rejected-cap",
          error: asError(err),
          message: "playback continues without a bitrate cap",
        });
      }
    }
    config.onReady?.(player);
    player.initialize(el, config.url, config.autoplay ?? false);
  }

  return {
    cacheKey,
    format,
    get player() {
      return hls ?? dashPlayer;
    },
    get totalSize() {
      return 0;
    },
    get playing() {
      return !!video && !video.paused && !video.ended;
    },
    get currentTime() {
      return video?.currentTime ?? 0;
    },
    get duration() {
      return video && isFinite(video.duration) ? video.duration : 0;
    },

    on(type, listener, opts) {
      let set = listeners.get(type);
      if (!set) {
        set = new Set();
        listeners.set(type, set);
      }
      set.add(listener as Listener);
      // `cacheProgress` is the one type whose producer is retunable, so its
      // options travel with the subscription rather than being set on the
      // stream: the rate the producer runs at is the finest any live subscriber
      // asked for, which it cannot know from one of them.
      const dropCadence =
        type === "cacheProgress" ? progressCadence.add(opts) : null;
      return () => {
        listeners.get(type)?.delete(listener as Listener);
        dropCadence?.();
      };
    },

    async attach(el) {
      video = el;
      wireDomEvents(el);
      if (format === "hls") await attachHls(el);
      else await attachDash(el);
      if (config.autoplay && format === "hls") {
        try {
          await el.play();
        } catch {
          /* autoplay may be blocked; ignore */
        }
      }
    },

    play() {
      return video?.play() ?? Promise.resolve();
    },
    pause() {
      video?.pause();
    },
    seek(timeMs) {
      if (video) video.currentTime = timeMs / 1000;
    },
    async getBufferedRanges() {
      // The cache's coverage of the composite, not the MSE buffer - hls.js and
      // dash.js own that one and it is in time, not bytes. Empty until the
      // first member lands, which is also the honest answer before then.
      if (!readCoverage) return [];
      try {
        return await readCoverage();
      } catch {
        return [];
      }
    },

    cancel() {
      try {
        hls?.destroy?.();
      } catch {
        /* best effort */
      }
      try {
        dashDetach?.();
        dashPlayer?.destroy?.();
      } catch {
        /* best effort */
      }
      if (video) {
        for (const [name, fn] of domHandlers) video.removeEventListener(name, fn);
        try {
          video.pause();
        } catch {
          /* best effort */
        }
      }
      domHandlers.length = 0;
      hls = null;
      dashPlayer = null;
      dashDetach = null;
      video = null;
      listeners.clear();
    },
  };
}
