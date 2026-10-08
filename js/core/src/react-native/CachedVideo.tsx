/**
 * CachedVideo on the JS core - the simple tier (download-then-play).
 *
 * Downloads the whole file via the cache's `get()` (a first-class cache entry -
 * TTL / tags / pinned / eviction parity), then plays the resulting local blob
 * URL in a plain `<video>` element. No MSE / streaming machinery is involved in
 * playback. For progressive stream-while-cache, use `<StreamingVideo>` instead.
 *
 * A `<video>` element means react-native-web, which means the JS engine, which
 * is why this lives here rather than in `media-cache-react-native` - that
 * package is the C++ engine's, and its `<CachedVideo>` renders the native view
 * (docs/react-native-core-peer-dependency.md §11). The props are declared to
 * match, so app code moves between the two.
 */
import React, { forwardRef, useContext, useEffect, useImperativeHandle, useRef, useState } from 'react';
import {
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import type { DownloadMode, CacheStrategy, CacheRequestOptions, ByteRange } from '../types.js';
import {
  applyWebPlaybackProps,
  type VideoPlaybackProps,
  type VideoCacheProgressEvent,
} from './video-playback.js';
import { CacheBackendContext } from './context.js';
import { detectAdaptiveFormat } from '../video/adaptive-format.js';

export interface CachedVideoSource {
  cacheKey: string;
  url: string;
  /** Retained for API symmetry with `<StreamingVideo>`; ignored here - the
   * simple tier always downloads the full file before playback. */
  downloadMode?: DownloadMode;
  cacheStrategy?: CacheStrategy;
  /** Ignored on the simple tier (no MSE). Kept for source-shape symmetry. */
  mimeType?: string;
}

export interface CachedVideoHandle {
  seekTo(seconds: number): void;
  /** Cached **byte** ranges for this key, as reported by the cache. */
  getBufferedRanges(): Promise<ByteRange[]>;
  readonly totalSize: number;
}

export interface CachedVideoProps extends VideoPlaybackProps {
  source: CachedVideoSource;
  /**
   * Full passthrough of `get()` options for the underlying download -
   * `retry`, `strategy`, `ttl`, `tags`, `priority`, `pinned`, `headers`,
   * `resolveSignedUrl`, `ignoreServerHeaders`, `includeQueryString`, …
   * Merged over the convenience fields on `source` (an explicit
   * `options.strategy` / `options.cacheKey` wins).
   */
  options?: CacheRequestOptions;
  cacheInstanceId?: number;
  /**
   * MediaCache instance to use on web. When omitted, the cache/backend is
   * obtained from the nearest CacheProvider context.
   */
  cache?: any;
  paused?: boolean;
  controls?: boolean;
  resizeMode?: 'contain' | 'cover' | 'stretch';
  style?: StyleProp<ViewStyle>;
  onLoad?: (data: { duration: number }) => void;
  /** **Playback** progress (playhead + buffered duration). For **cache**
   * progress use {@link onCacheProgress}. */
  onProgress?: (data: {
    currentTime: number;
    playableDuration: number;
  }) => void;
  /**
   * **Cache** (download) progress push event. Forwarded from the `get()`
   * handle; `ranges` is the single contiguous `[{ start: 0, end: cachedBytes }]`
   * that download-then-play produces. Mirrors the web `cacheProgress` shape.
   */
  onCacheProgress?: (data: VideoCacheProgressEvent) => void;
  onEnd?: () => void;
  onPlaybackStateChanged?: (data: { isPlaying: boolean }) => void;
}

const RESIZE_MODE_TO_OBJECT_FIT: Record<string, string> = {
  contain: 'contain',
  cover: 'cover',
  stretch: 'fill',
};

// Living in the core means the provider's context is a plain import. From the
// binding it had to be a `require()` in a try/catch, because the core might not
// have been installed at all.
const BackendContext = CacheBackendContext;

export const CachedVideo = forwardRef<CachedVideoHandle, CachedVideoProps>(function CachedVideo({
  source,
  options,
  cache: cacheProp,
  paused = false,
  controls = true,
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
}, ref) {
  const backend: any = useContext(BackendContext);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [, setReady] = useState(false);

  // Latest playback props, read by the setup effect without forcing a rebuild.
  const playback: VideoPlaybackProps = { muted, loop, volume, rate, poster, playsInline, preload, videoProps };
  const playbackRef = useRef(playback);
  playbackRef.current = playback;

  useImperativeHandle(ref, () => ({
    seekTo(seconds: number) {
      const v = videoRef.current;
      if (v) v.currentTime = seconds;
    },
    // The cache's byte coverage for this key, which is what the native tier
    // reports from `NativeMediaCache.getBufferedRanges`. This used to read the
    // video element's `buffered` instead and hand back *seconds* - the same
    // method on the same public component meaning two different things
    // depending on the platform it ran on. Both sides declared an anonymous
    // `{ start, end }`, so neither the types nor the cross-package parity
    // assertion could see it; naming the unit is what surfaced it.
    async getBufferedRanges(): Promise<ByteRange[]> {
      const cacheKey = sourceRef.current?.cacheKey;
      if (!backend?.getBufferedRanges || !cacheKey) return [];
      try {
        return (await backend.getBufferedRanges(cacheKey)) ?? [];
      } catch {
        return [];
      }
    },
    get totalSize() {
      return 0;
    },
  }), []);

  const sourceRef = useRef(source);
  sourceRef.current = source;
  const optionsRef = useRef(options);
  optionsRef.current = options;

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
    let cancelGet: (() => void) | null = null;
    let offProgress: (() => void) | null = null;

    (async () => {
      // An adaptive manifest is not a file, and this tier only knows how to
      // download files. Left to run, `get()` would happily cache the manifest
      // text and hand its blob URL to `<video>`, which cannot play it (no
      // browser plays HLS natively bar Safari, and the segment URLs inside are
      // relative to the *origin* URL, not to a blob:). The result is a black
      // element and no error - so raise one.
      const adaptive = detectAdaptiveFormat(sourceRef.current.url);
      if (adaptive) {
        console.error(
          `[MediaCache] CachedVideo: "${sourceRef.current.url}" is ${adaptive.toUpperCase()}. ` +
            'This component downloads a whole file and then plays it, so it cannot ' +
            'play a manifest. Use <StreamingVideo> instead - it routes HLS/DASH ' +
            'through hls.js / dash.js with the same caching.',
        );
        return;
      }

      // Resolve the cache/backend: explicit prop > context backend.
      const resolved: any = cacheProp ?? backend ?? null;
      if (!resolved || typeof resolved.get !== 'function') {
        console.error(
          'CachedVideo (web): No cache/backend available. ' +
            'Pass a `cache` prop or wrap your app with ' +
            '<CacheProvider value={backend}> from media-cache/react-native.',
        );
        return;
      }

      let localSrc = sourceRef.current.url;
      try {
        const handle = resolved.get(sourceRef.current.url, {
          cacheKey: sourceRef.current.cacheKey,
          strategy: sourceRef.current.cacheStrategy,
          ...optionsRef.current,
        });
        if (handle && typeof handle.cancel === 'function') {
          cancelGet = () => handle.cancel();
        }
        // Forward download progress as cache progress (single contiguous range).
        //
        // Read off the `downloadProgress` event rather than `onChange`:
        // `HandleState` no longer carries `bytesReceived` / `totalBytes` (they
        // were the reason every handle held a subscription to a high-frequency
        // event just to keep them warm), so `onChange` reported 0 for the whole
        // download. Still gated on a consumer actually wanting progress, which
        // is what keeps the underlying event ungated-work-free otherwise.
        if (onCacheProgressRef.current && handle && typeof handle.on === 'function') {
          offProgress = handle.on('downloadProgress', (e: any) => {
            const totalSize = e?.totalBytes ?? 0;
            const cachedBytes = e?.bytesReceived ?? 0;
            onCacheProgressRef.current?.({
              cachedBytes,
              totalSize,
              percent:
                e?.percent ??
                (totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0),
              ranges: cachedBytes > 0 ? [{ fromBytes: 0, toBytes: cachedBytes }] : [],
            });
          });
        }
        const result = await handle;
        if (destroyed) return;
        localSrc = result?.src ?? sourceRef.current.url;
      } catch {
        // Fall back to direct playback from the origin URL on failure.
        if (destroyed) return;
      }

      const objectFit = RESIZE_MODE_TO_OBJECT_FIT[resizeMode] ?? 'contain';
      const video = document.createElement('video');
      video.src = localSrc;
      video.controls = controls;
      video.autoplay = !paused;
      video.playsInline = true;
      video.setAttribute('playsinline', '');
      applyWebPlaybackProps(video, playbackRef.current);
      video.style.width = '100%';
      video.style.height = '100%';
      video.style.objectFit = objectFit;
      video.style.backgroundColor = '#000';

      video.addEventListener('loadedmetadata', () => {
        onLoadRef.current?.({ duration: video.duration });
      });
      video.addEventListener('timeupdate', () => {
        const buffered =
          video.buffered.length > 0
            ? video.buffered.end(video.buffered.length - 1)
            : 0;
        onProgressRef.current?.({
          currentTime: video.currentTime,
          playableDuration: buffered,
        });
      });
      video.addEventListener('playing', () =>
        onPlaybackStateRef.current?.({ isPlaying: true }),
      );
      video.addEventListener('pause', () =>
        onPlaybackStateRef.current?.({ isPlaying: false }),
      );
      video.addEventListener('ended', () => onEndRef.current?.());

      videoRef.current = video;
      container.appendChild(video);
      setReady(true);

      if (!paused) video.play().catch(() => {});
    })();

    return () => {
      destroyed = true;
      offProgress?.();
      offProgress = null;
      cancelGet?.();
      cancelGet = null;
      videoRef.current = null;
      if (container) container.innerHTML = '';
    };
  }, [source.cacheKey, source.url, options, backend, cacheProp, controls, resizeMode, paused]);

  useEffect(() => {
    const v = videoRef.current;
    if (!v) return;
    if (paused) v.pause();
    else v.play().catch(() => {});
  }, [paused]);

  // Live-update playback props on the bound element without rebuilding it.
  useEffect(() => {
    const v = videoRef.current;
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
