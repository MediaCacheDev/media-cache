/**
 * Native implementation of CachedVideo - the simple tier (download-then-play).
 *
 * Approach 1: the whole file is downloaded on the JS side via the native cache's
 * `backend.get()` (a first-class cache entry - TTL / tags / pinned / eviction
 * parity), which returns a complete local `file://` URI. That URI is then handed
 * to the native `CachedVideoView` in `playbackMode="file"`, where it plays
 * through a plain ExoPlayer / AVPlayer with NO cache data source / resource
 * loader in the playback path (instant/exact seek, fully decoupled from the
 * cache).
 *
 * For progressive stream-while-cache, use `<StreamingVideo>` instead.
 */
import React, {
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  forwardRef,
  useImperativeHandle,
} from 'react';
import {
  StyleSheet,
  UIManager,
  View,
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
  GetOptions,
  VideoCacheProgressEvent,
  ByteRange,
} from './types';
import mediaCacheModule from './NativeMediaCache';
import type { VideoPlaybackProps } from './video-playback';
import { CacheBackendContext } from './backend-context';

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
  options?: GetOptions;
  /**
   * Native cache instance for buffered-range / total-size queries. When
   * omitted, it is resolved from the nearest `<CacheProvider>`
   * (`cache.instanceId` on a `NativeMediaCache`).
   */
  cacheInstanceId?: number;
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
   * **Cache** (download) progress push event. Since the simple tier downloads
   * the whole file before playback, `ranges` is a single contiguous
   * `[{ fromBytes: 0, toBytes: cachedBytes }]` that grows to `totalSize`. Mirrors the
   * web `cacheProgress` shape for a consistent buffer-bar API.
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
  style?: StyleProp<ViewStyle>;
  onLoad?: (e: NativeSyntheticEvent<{ duration: number }>) => void;
  onProgress?: (
    e: NativeSyntheticEvent<{
      currentTime: number;
      playableDuration: number;
    }>,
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

export const CachedVideo = forwardRef<CachedVideoHandle, CachedVideoProps>(
  function CachedVideo(
    {
      source,
      options,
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
    const provider = useContext(BackendContext);
    // Explicit prop wins; otherwise resolve from the nearest <CacheProvider>.
    const cacheInstanceId =
      cacheInstanceIdProp ?? resolveBackend(provider)?._nativeInstanceId ?? 0;
    const nativeRef = useRef<any>(null);
    const [localSrc, setLocalSrc] = useState<string | null>(null);
    // `totalSize` is a synchronous getter; the native lookup is async - cache
    // the last known value and refresh it on load / on demand.
    const totalSizeRef = useRef(0);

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
        // keep the last known value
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

    // Download-then-play: fully cache the file on the JS side, then feed the
    // resulting local file URI to the native plain-file player.
    useEffect(() => {
      let cancelled = false;
      let cancelGet: (() => void) | null = null;
      setLocalSrc(null);

      const backend = resolveBackend(provider);
      if (!backend) {
        console.error(
          'CachedVideo (native): No backend available. Wrap your app with ' +
            '<CacheProvider value={backend}> from media-cache/react-native.',
        );
        return;
      }

      const handle = backend.get(source.url, {
        cacheKey: source.cacheKey,
        strategy: source.cacheStrategy,
        ...options,
      });
      if (handle && typeof handle.cancel === 'function') {
        cancelGet = () => handle.cancel();
      }

      Promise.resolve(handle)
        .then((result: any) => {
          if (cancelled) return;
          setLocalSrc(result?.src ?? source.url);
        })
        .catch(() => {
          if (cancelled) return;
          // Fall back to direct playback from the origin URL.
          setLocalSrc(source.url);
        });

      return () => {
        cancelled = true;
        cancelGet?.();
        cancelGet = null;
      };
    }, [source.cacheKey, source.url, source.cacheStrategy, options, provider]);

    // Cache (download) progress: the simple tier caches on the JS side via
    // `backend.get()`, so there's no native cache-write stream to listen to -
    // forward per-key `downloadProgress` instead, synthesizing the single
    // contiguous byte range that download-then-play produces.
    useEffect(() => {
      if (!onCacheProgress) return;
      const backend = resolveBackend(provider);
      if (!backend || typeof backend.on !== 'function') return;
      const unsub = backend.on('downloadProgress', (e: any) => {
        if (e?.cacheKey !== source.cacheKey) return;
        const totalSize =
          totalSizeRef.current > 0
            ? totalSizeRef.current
            : typeof e.sizeBytes === 'number'
              ? e.sizeBytes
              : 0;
        const percent = typeof e.percent === 'number' ? e.percent : 0;
        const cachedBytes =
          totalSize > 0 ? Math.round((percent / 100) * totalSize) : 0;
        onCacheProgress({
          cachedBytes,
          totalSize,
          percent,
          ranges: cachedBytes > 0 ? [{ fromBytes: 0, toBytes: cachedBytes }] : [],
        });
      });
      return () => {
        try {
          unsub?.();
        } catch {
          /* ignore */
        }
      };
    }, [onCacheProgress, provider, source.cacheKey]);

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

    // Until the file is cached, render a black placeholder.
    if (!localSrc) {
      return <View style={[styles.default, style]} />;
    }

    return (
      <NativeCachedVideoView
        ref={nativeRef}
        source={{
          cacheKey: source.cacheKey,
          url: localSrc,
          downloadMode: 'full',
          cacheStrategy: source.cacheStrategy ?? 'cache-first',
        }}
        cacheInstanceId={cacheInstanceId}
        playbackMode="file"
        paused={paused}
        controls={controls}
        resizeMode={resizeMode}
        muted={muted}
        loop={loop}
        volume={volume}
        rate={rate}
        style={[styles.default, style]}
        onLoad={handleLoad}
        onProgress={handleProgress}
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
