/**
 * StreamingVideo on the JS core - the streaming tier (stream-while-cache).
 *
 * Drives a `<video>` element via `cache.stream()`, which handles fMP4
 * transmuxing, buffer-window feeding, seek recovery, stall detection, and
 * (when a Service Worker is active) the serve-and-fill pull path automatically.
 *
 * MSE and a `<video>` element mean react-native-web, so this belongs to the JS
 * engine's package; `media-cache-react-native` has the native counterpart,
 * which drives the ExoPlayer / AVPlayer view over the C++ engine
 * (docs/react-native-core-peer-dependency.md §11).
 *
 * For simple download-then-play, use `<CachedVideo>` instead.
 */
import React, { forwardRef, useContext, useEffect, useImperativeHandle, useRef } from 'react';
import {
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import type { DownloadMode, CacheStrategy, StreamOptions, VideoShape, ByteRange } from '../types.js';
import {
  applyWebPlaybackProps,
  type VideoPlaybackProps,
  type VideoCacheProgressEvent,
} from './video-playback.js';
import { CacheBackendContext, useAdaptiveLibs } from './context.js';

export interface StreamingVideoSource {
  cacheKey: string;
  url: string;
  downloadMode?: DownloadMode;
  cacheStrategy?: CacheStrategy;
  /** MIME type for MSE on web (e.g. 'video/mp4; codecs="avc1.42E01E"'). Ignored on native. */
  mimeType?: string;
  /**
   * Full streaming option bundle forwarded to `cache.stream()` - the streaming
   * knobs (`prefetchBytes`/`prefetchSeconds`/`fetchAheadSeconds`/`downloadMode`)
   * plus the request set (ttl/tags/headers/priority/retry/pinned/strategy) that
   * makes the streamed video a first-class cache entry. The native
   * `<StreamingVideo>` takes its own `StreamingSessionOptions` here, which
   * carries the same names for everything both engines can do. The convenience
   * fields above (`downloadMode`/`cacheStrategy`) win when set.
   */
  options?: StreamOptions;
  /**
   * What unit eviction reclaims from this video: `'whole'` or `'chunk'`.
   * Undefined inherits the cache-level `videoEvictionMode`.
   */
  videoEvictionMode?: VideoShape;
  /**
   * Adaptive streaming format. On **web**, `'hls'` / `'dash'` routes playback
   * through hls.js / dash.js with cache interception - supply the library via
   * `<AdaptiveLibsProvider>` or the `hlsLib` / `dashLib` prop, as installing
   * it is not on its own enough (see {@link StreamingVideoProps.hlsLib}).
   * When omitted, the format is sniffed from the URL extension
   * (`.m3u8`/`.mpd`) - set this for signed / extensionless manifest URLs.
   * Ignored on native, which detects HLS/DASH from the URL/streamOptions.
   */
  format?: 'hls' | 'dash';
}

export interface StreamingVideoHandle {
  seekTo(seconds: number): void;
  /** Cached **byte** ranges, forwarded from the streaming handle. */
  getBufferedRanges(): Promise<ByteRange[]>;
  readonly totalSize: number;
}

export interface StreamingVideoProps extends VideoPlaybackProps {
  source: StreamingVideoSource;
  cacheInstanceId?: number;
  /**
   * MediaCache instance to use for video streaming on web.
   * The video will use the cache's storage, fetcher, strategy, and
   * participate in its eviction policies.
   * When omitted, the cache is obtained from the nearest CacheProvider context.
   */
  cache?: any;
  paused?: boolean;
  controls?: boolean;
  /**
   * When `false`, attach the stream but don't proactively run the fetch-ahead
   * loop until the user plays (the element's `play` event resumes it). Combine
   * with `source.options.prefetchSeconds` for "warm head, then idle". Defaults
   * to `true`. **Web only** - native players pre-buffer per their own load
   * control, so this is a no-op there.
   */
  autoStart?: boolean;
  resizeMode?: 'contain' | 'cover' | 'stretch';
  style?: StyleProp<ViewStyle>;
  onLoad?: (data: { duration: number }) => void;
  /** **Playback** progress (playhead + buffered duration). For **cache**
   * progress (byte ranges) use {@link onCacheProgress}. */
  onProgress?: (data: {
    currentTime: number;
    playableDuration: number;
  }) => void;
  /**
   * **Cache** progress push event - cached bytes / percent / byte `ranges`.
   * Forwarded from the web `cacheProgress` event. Use with
   * `mapBytesToTimeline()` + `<CacheBufferBar>` for a cached-range bar.
   */
  onCacheProgress?: (data: VideoCacheProgressEvent) => void;
  onEnd?: () => void;
  onPlaybackStateChanged?: (data: { isPlaying: boolean }) => void;
  /**
   * The `hls.js` constructor, for an HLS source on web. Overrides any
   * `<AdaptiveLibsProvider>` above, which is the usual way to supply it.
   *
   * One of the two must provide it: the library is not a dependency of this
   * package, and the runtime fallback (`import("hls.js")`) cannot resolve a
   * bare specifier in a browser. **Web only.**
   */
  hlsLib?: unknown;
  /** The `dashjs` module, for a DASH source on web. See {@link hlsLib}. */
  dashLib?: unknown;
}

const RESIZE_MODE_TO_OBJECT_FIT: Record<string, string> = {
  contain: 'contain',
  cover: 'cover',
  stretch: 'fill',
};

// A plain import now that this lives beside the provider - from the binding it
// had to be a `require()` in a try/catch, because the core might not have been
// installed at all.
const BackendContext = CacheBackendContext;

export const StreamingVideo = forwardRef<StreamingVideoHandle, StreamingVideoProps>(function StreamingVideo({
  source,
  cache: cacheProp,
  paused = false,
  controls = true,
  autoStart = true,
  resizeMode = 'contain',
  style,
  onLoad,
  onProgress,
  onCacheProgress,
  onEnd,
  onPlaybackStateChanged,
  muted,
  loop,
  volume,
  rate,
  poster,
  playsInline,
  preload,
  videoProps,
  hlsLib,
  dashLib,
}, ref) {
  const backend: any = useContext(BackendContext);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<any>(null);

  // Prop wins over the provider, so one app-wide wiring can still be overridden
  // for a single video (a specific hls.js build, say).
  const providedLibs = useAdaptiveLibs();
  const libsRef = useRef({ hls: hlsLib ?? providedLibs?.hls, dash: dashLib ?? providedLibs?.dash });
  libsRef.current = { hls: hlsLib ?? providedLibs?.hls, dash: dashLib ?? providedLibs?.dash };

  // Latest playback props, read by the setup effect without forcing a rebuild.
  const playback: VideoPlaybackProps = { muted, loop, volume, rate, poster, playsInline, preload, videoProps };
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  useImperativeHandle(ref, () => ({
    seekTo(seconds: number) {
      const p = playerRef.current;
      if (p?.handle) p.handle.seek(seconds * 1000);
      else if (p?.video) p.video.currentTime = seconds;
    },
    async getBufferedRanges() {
      const p = playerRef.current;
      if (p?.handle?.getBufferedRanges) return p.handle.getBufferedRanges();
      return [];
    },
    get totalSize() {
      return playerRef.current?.handle?.totalSize ?? 0;
    },
  }), []);

  const sourceRef = useRef(source);
  sourceRef.current = source;

  const autoStartRef = useRef(autoStart);
  autoStartRef.current = autoStart;

  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const onCacheProgressRef = useRef(onCacheProgress);
  onCacheProgressRef.current = onCacheProgress;
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;
  const onPlaybackStateRef = useRef(onPlaybackStateChanged);
  onPlaybackStateRef.current = onPlaybackStateChanged;

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let destroyed = false;

    (async () => {
      try {
        // Resolve the core cache: prop > the JS engine's behind the context's cache
        const resolvedCache: any =
          cacheProp ??
          backend?._core ??
          null;

        if (!resolvedCache) {
          console.error(
            'StreamingVideo (web): No MediaCache instance available. ' +
              'Either pass a `cache` prop or wrap your app with ' +
              '<CacheProvider value={backend}> from media-cache/react-native.',
          );
          const fallback = document.createElement('video');
          fallback.src = sourceRef.current.url;
          fallback.controls = controls;
          fallback.autoplay = !paused;
          fallback.playsInline = true;
          applyWebPlaybackProps(fallback, playbackRef.current);
          fallback.style.width = '100%';
          fallback.style.height = '100%';
          fallback.style.backgroundColor = '#000';
          container.appendChild(fallback);
          return;
        }

        if (destroyed) return;

        const mimeType =
          sourceRef.current.mimeType ?? 'video/mp4; codecs="avc1.42E01E"';

        // Create + style the element; cache.stream() drives it (MSE or SW).
        const objectFit = RESIZE_MODE_TO_OBJECT_FIT[resizeMode] ?? 'contain';
        const video = document.createElement('video');
        video.controls = controls;
        video.autoplay = !paused;
        video.playsInline = true;
        video.setAttribute('playsinline', '');
        applyWebPlaybackProps(video, playbackRef.current);
        video.style.width = '100%';
        video.style.height = '100%';
        video.style.objectFit = objectFit;
        video.style.backgroundColor = '#000';

        const opts = sourceRef.current.options ?? {};

        // One call for both lanes: `cache.stream()` sniffs `.m3u8` / `.mpd`
        // (or an explicit `format`) and returns an adaptive handle backed by
        // hls.js / dash.js, otherwise a progressive MSE/SW one. Either way it
        // is a `StreamHandle`, so everything below is shared.
        //
        // This component used to make that choice itself and call
        // `createAdaptiveStream()` directly, which quietly cost the adaptive
        // path what only `stream()` does with the options: `prefetchSeconds`
        // warming of the chosen rendition, config-aware cache-key resolution,
        // and any way at all to pass the player library through.
        const handle = resolvedCache.stream(sourceRef.current.url, {
          ...opts,
          cacheKey: sourceRef.current.cacheKey,
          mimeType,
          // Convenience fields win over the bundle when set (mirrors native).
          ...(sourceRef.current.format ? { format: sourceRef.current.format } : {}),
          ...(sourceRef.current.downloadMode
            ? { downloadMode: sourceRef.current.downloadMode }
            : {}),
          ...(sourceRef.current.cacheStrategy
            ? { strategy: sourceRef.current.cacheStrategy }
            : {}),
          ...(sourceRef.current.videoEvictionMode
            ? { videoEvictionMode: sourceRef.current.videoEvictionMode }
            : {}),
          // Ignored outright on the progressive path, so they cost nothing when
          // the source turns out not to be a manifest.
          ...(libsRef.current.hls ? { hlsLib: libsRef.current.hls } : {}),
          ...(libsRef.current.dash ? { dashLib: libsRef.current.dash } : {}),
        });

        playerRef.current = { handle, video };

        handle.on('timeupdate', (evt: any) => {
          onProgressRef.current?.({
            currentTime: evt.currentTime,
            playableDuration: evt.duration,
          });
        });
        handle.on('playing', () => onPlaybackStateRef.current?.({ isPlaying: true }));
        handle.on('pause', () => onPlaybackStateRef.current?.({ isPlaying: false }));
        handle.on('ended', () => onEndRef.current?.());
        handle.on('complete', () => onEndRef.current?.());

        // Cache progress (byte ranges) - only subscribe when a consumer wants
        // it, so the underlying session doesn't compute ranges needlessly.
        if (onCacheProgressRef.current) {
          handle.on('cacheProgress', (evt: any) => {
            onCacheProgressRef.current?.({
              cachedBytes: evt.cachedBytes,
              totalSize: evt.totalSize,
              percent: evt.percent,
              ranges: evt.ranges ?? [],
            });
          });
        }

        // Fire onLoad when metadata is available
        video.addEventListener('loadedmetadata', () => {
          onLoadRef.current?.({ duration: video.duration });
        });

        container.appendChild(video);

        const session = await handle.attach(video);
        if (destroyed) {
          handle.cancel();
          return;
        }

        // autoStart=false: attached + (optional) prefetch only, no fetch-ahead
        // loop until the user plays. stopCaching() halts the proactive loop;
        // the element's `play` event resumes it.
        if (autoStartRef.current === false) {
          session?.stopCaching?.();
        }

        if (!paused) {
          handle.play().catch(() => {});
        }
      } catch (err) {
        // The fallback below is an *uncached* element with none of the
        // `onLoad` / `onProgress` / `onCacheProgress` wiring, so a silent
        // catch here degrades playback to "plays from the network, reports
        // nothing" - indistinguishable from a stalled player. Say so.
        console.error(
          '[MediaCache] StreamingVideo (web): cache-backed playback failed, ' +
            'falling back to direct network playback (no caching, no events).',
          err,
        );
        if (!destroyed && containerRef.current) {
          // Drop the half-attached element first - otherwise the container
          // ends up with two <video>s, the dead one still holding the
          // `loadedmetadata` listener that will now never fire.
          containerRef.current.innerHTML = '';
          const fallback = document.createElement('video');
          fallback.src = sourceRef.current.url;
          fallback.controls = controls;
          fallback.autoplay = !paused;
          fallback.playsInline = true;
          applyWebPlaybackProps(fallback, playbackRef.current);
          fallback.style.width = '100%';
          fallback.style.height = '100%';
          fallback.style.backgroundColor = '#000';
          containerRef.current.appendChild(fallback);
        }
      }
    })();

    return () => {
      destroyed = true;
      playerRef.current?.handle?.cancel?.();
      playerRef.current = null;
      if (container) container.innerHTML = '';
    };
  }, [source.cacheKey, source.url, source.format, backend, cacheProp, controls, resizeMode, paused]);

  useEffect(() => {
    const p = playerRef.current;
    if (!p?.handle) return;
    if (paused) {
      p.handle.pause();
    } else {
      p.handle.play().catch(() => {});
    }
  }, [paused]);

  // Live-update playback props on the bound element without rebuilding it.
  useEffect(() => {
    const v = playerRef.current?.video;
    if (v) applyWebPlaybackProps(v, playbackRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [muted, loop, volume, rate, poster, playsInline, preload]);

  const containerElement = React.createElement('div', {
    ref: containerRef,
    style: {
      width: '100%',
      height: '100%',
      backgroundColor: '#000',
    },
  });

  return (
    <View style={[styles.default, style]}>{containerElement}</View>
  );
});

const styles = StyleSheet.create({
  default: {
    backgroundColor: '#000',
  },
});
