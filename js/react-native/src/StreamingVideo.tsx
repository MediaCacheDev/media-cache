/**
 * Native implementation of StreamingVideo - the streaming tier
 * (stream-while-cache). Renders the native `CachedVideoView` which feeds the
 * platform player (ExoPlayer / AVPlayer) from the native cache via a custom
 * data source / resource loader (range/progressive streaming).
 *
 * For simple download-then-play, use `<CachedVideo>` instead.
 */
import React, {
  useCallback,
  useContext,
  useRef,
  forwardRef,
  useImperativeHandle,
} from 'react';
import {
  StyleSheet,
  UIManager,
  findNodeHandle,
  type HostComponent,
  type StyleProp,
  type ViewStyle,
  type NativeSyntheticEvent,
} from 'react-native';
import { NativeCachedVideoView as SharedCachedVideoView } from './NativeCachedVideoView';
import type {
  DownloadMode,
  CacheStrategy,
  StreamingSessionOptions,
  VideoCacheProgressEvent,
  VideoShape,
  ByteRange,
} from './types';
import { serializeStreamOptions } from './native-media-cache';
import mediaCacheModule from './NativeMediaCache';
import type { VideoPlaybackProps } from './video-playback';
import { CacheBackendContext } from './backend-context';

export interface StreamingVideoSource {
  cacheKey: string;
  url: string;
  downloadMode?: DownloadMode;
  cacheStrategy?: CacheStrategy;
  mimeType?: string;
  /**
   * Adaptive-streaming format override. When set, wins over URL-extension
   * sniffing so signed / extensionless manifest URLs still route through the
   * per-video store (ExoPlayer VideoMemberStore / AVPlayer HLS proxy). `'dash'`
   * is a no-op on iOS (unsupported → progressive fallback).
   */
  format?: 'hls' | 'dash';
  /**
   * Full per-request cache options (ttl / tags / headers / priority / retry /
   * pinned / …) - the same `GetOptions` set used by the imperative
   * `createStreamingSession`. Makes the streamed video a first-class cache
   * entry. `resolveSignedUrl` can't cross the view boundary; resolve the URL in
   * JS and pass the resolved `url`.
   */
  options?: StreamingSessionOptions;
  /**
   * Per-call eviction unit: `'chunk'` (reclaim individual chunks) or `'whole'`
   * (evict the whole video). Omitted inherits the cache-level
   * `videoEvictionMode`.
   */
  videoEvictionMode?: VideoShape;
}

export interface StreamingVideoHandle {
  seekTo(seconds: number): void;
  /** Cached **byte** ranges for this key, as reported by the cache. */
  getBufferedRanges(): Promise<ByteRange[]>;
  readonly totalSize: number;
}

export interface StreamingVideoProps extends VideoPlaybackProps {
  source: StreamingVideoSource;
  /**
   * Native cache instance to stream from. When omitted, it is resolved from the
   * nearest `<CacheProvider>` (`cache.instanceId` on a `NativeMediaCache`).
   */
  cacheInstanceId?: number;
  paused?: boolean;
  controls?: boolean;
  /**
   * Accepted for cross-platform API symmetry with the web `<StreamingVideo>`.
   * **No-op on native** - ExoPlayer/AVPlayer pre-buffer per their own load
   * control, so the fetch-ahead window can't be deferred independently of
   * playback. Use `source.options.prefetchSeconds`/`fetchAheadSeconds` to size
   * the buffer instead.
   */
  autoStart?: boolean;
  resizeMode?: 'contain' | 'cover' | 'stretch';
  style?: StyleProp<ViewStyle>;
  onLoad?: (data: { duration: number }) => void;
  /** **Playback** progress (playhead + buffered duration). For **cache**
   * progress (cached bytes / byte ranges) use {@link onCacheProgress}. */
  onProgress?: (data: {
    currentTime: number;
    playableDuration: number;
  }) => void;
  /**
   * **Cache** progress push event - cached bytes / percent / byte `ranges`,
   * mirroring the web `cacheProgress`. Use with `mapBytesToTimeline()` +
   * `<CacheBufferBar>` to render a cached-range bar without polling.
   */
  onCacheProgress?: (data: VideoCacheProgressEvent) => void;
  onEnd?: () => void;
  onPlaybackStateChanged?: (data: { isPlaying: boolean }) => void;
}

interface NativeProps {
  source: {
    cacheKey: string;
    url: string;
    downloadMode: string;
    cacheStrategy: string;
    streamOptionsJson?: string;
    videoEvictionMode?: string;
    format?: string;
  };
  cacheInstanceId: number;
  playbackMode: string;
  paused: boolean;
  controls: boolean;
  resizeMode: string;
  muted?: boolean;
  loop?: boolean;
  volume?: number;
  rate?: number;
  /** Gate native cache-progress polling/emission to when JS is listening. */
  reportCacheProgress?: boolean;
  style?: StyleProp<ViewStyle>;
  onLoad?: (e: NativeSyntheticEvent<{ duration: number }>) => void;
  onProgress?: (
    e: NativeSyntheticEvent<{
      currentTime: number;
      playableDuration: number;
    }>,
  ) => void;
  onCacheProgress?: (
    e: NativeSyntheticEvent<VideoCacheProgressEvent>,
  ) => void;
  onEnd?: (e: NativeSyntheticEvent<{}>) => void;
  onPlaybackStateChanged?: (
    e: NativeSyntheticEvent<{ isPlaying: boolean }>,
  ) => void;
}

// Shared single registration (see ./NativeCachedVideoView) - re-cast to the
// props this component uses. Registering the view name twice throws
// "Tried to register two views with the same name CachedVideoView".
const NativeCachedVideoView =
  SharedCachedVideoView as unknown as HostComponent<NativeProps>;

// The context object is shared with `media-cache/react-native` through a
// global, so a `<CacheProvider>` mounted from either package is visible here.
// This used to be a `require()` of the core in a try/catch, which Metro
// resolves at build time - see ./backend-context.ts.
const BackendContext = CacheBackendContext;

function resolveBackend(provider: any): any {
  if (!provider) return null;
  // Single backend has a `get` function; a registry is a plain object.
  if (typeof provider.get === 'function') return provider;
  return provider.default ?? null;
}

export const StreamingVideo = forwardRef<StreamingVideoHandle, StreamingVideoProps>(
  function StreamingVideo(
    {
      source,
      cacheInstanceId: cacheInstanceIdProp,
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
    },
    ref,
  ) {
    // Explicit prop wins; otherwise resolve from the nearest <CacheProvider>.
    const provider = useContext(BackendContext);
    const cacheInstanceId =
      cacheInstanceIdProp ?? resolveBackend(provider)?._nativeInstanceId ?? 0;
    const nativeRef = useRef<any>(null);
    // `totalSize` is exposed as a synchronous getter on the handle, but the
    // native lookup is async - cache the last known value here and refresh it
    // on load / when buffered ranges are polled.
    const totalSizeRef = useRef(0);

    const nativeSource = useRef(
      (() => {
        const cacheStrategy = source.cacheStrategy ?? 'cache-first';
        const { streamOptionsJson, videoEvictionMode } = serializeStreamOptions(
          source.options,
          cacheStrategy,
        );
        const evictionMode = videoEvictionMode ?? source.videoEvictionMode;
        return {
          cacheKey: source.cacheKey,
          url: source.url,
          downloadMode: source.downloadMode ?? 'progressive',
          cacheStrategy,
          ...(streamOptionsJson ? { streamOptionsJson } : {}),
          // Absent rather than 'whole' when nobody chose: the prop reaches the
          // same resolver as the option bundle, which promotes an unset shape
          // and refuses an explicit one.
          ...(evictionMode ? { videoEvictionMode: evictionMode } : {}),
          ...(source.format ? { format: source.format } : {}),
        };
      })(),
    ).current;

    const refreshTotalSize = useCallback(async () => {
      try {
        const ts = await mediaCacheModule.getTotalSize(
          cacheInstanceId,
          source.cacheKey,
        );
        if (typeof ts === 'number' && ts > 0) {
          totalSizeRef.current = ts;
        }
      } catch {
        // leave the last known value in place
      }
    }, [cacheInstanceId, source.cacheKey]);

    useImperativeHandle(
      ref,
      () => ({
        seekTo(seconds: number) {
          const handle = findNodeHandle(nativeRef.current);
          if (handle != null) {
            UIManager.dispatchViewManagerCommand(handle, 'seekTo', [seconds]);
          }
        },
        async getBufferedRanges() {
          try {
            const ranges = (await mediaCacheModule.getBufferedRanges(
              cacheInstanceId,
              source.cacheKey,
            )) as ByteRange[];
            // Opportunistically learn the resource size while we're here so the
            // synchronous `totalSize` getter has a value once playback starts.
            if (totalSizeRef.current <= 0) {
              void refreshTotalSize();
            }
            return ranges ?? [];
          } catch {
            return [];
          }
        },
        get totalSize() {
          return totalSizeRef.current;
        },
      }),
      [cacheInstanceId, source.cacheKey, refreshTotalSize],
    );

    const handleLoad = useCallback(
      (e: NativeSyntheticEvent<{ duration: number }>) => {
        void refreshTotalSize();
        onLoad?.(e.nativeEvent);
      },
      [onLoad, refreshTotalSize],
    );

    const handleProgress = useCallback(
      (
        e: NativeSyntheticEvent<{
          currentTime: number;
          playableDuration: number;
        }>,
      ) => {
        onProgress?.(e.nativeEvent);
      },
      [onProgress],
    );

    const handleCacheProgress = useCallback(
      (e: NativeSyntheticEvent<VideoCacheProgressEvent>) => {
        const ev = e.nativeEvent;
        if (typeof ev.totalSize === 'number' && ev.totalSize > 0) {
          totalSizeRef.current = ev.totalSize;
        }
        onCacheProgress?.(ev);
      },
      [onCacheProgress],
    );

    const handleEnd = useCallback(
      (_e: NativeSyntheticEvent<{}>) => {
        onEnd?.();
      },
      [onEnd],
    );

    const handlePlaybackState = useCallback(
      (e: NativeSyntheticEvent<{ isPlaying: boolean }>) => {
        onPlaybackStateChanged?.(e.nativeEvent);
      },
      [onPlaybackStateChanged],
    );

    return (
      <NativeCachedVideoView
        ref={nativeRef}
        source={nativeSource}
        cacheInstanceId={cacheInstanceId}
        playbackMode="stream"
        paused={paused}
        controls={controls}
        resizeMode={resizeMode}
        muted={muted}
        loop={loop}
        volume={volume}
        rate={rate}
        reportCacheProgress={!!onCacheProgress}
        style={[styles.default, style]}
        onLoad={handleLoad}
        onProgress={handleProgress}
        onCacheProgress={onCacheProgress ? handleCacheProgress : undefined}
        onEnd={handleEnd}
        onPlaybackStateChanged={handlePlaybackState}
      />
    );
  },
);

const styles = StyleSheet.create({
  default: {
    backgroundColor: '#000',
  },
});
