/**
 * Native implementation of StreamingVideo — the streaming tier
 * (stream-while-cache). Renders the native `CachedVideoView` which feeds the
 * platform player (ExoPlayer / AVPlayer) from the native cache via a custom
 * data source / resource loader (range/progressive streaming).
 *
 * For simple download-then-play, use `<CachedVideo>` instead.
 */
import React, { useCallback, useRef, forwardRef, useImperativeHandle } from 'react';
import {
  requireNativeComponent,
  StyleSheet,
  UIManager,
  findNodeHandle,
  type ViewStyle,
  type NativeSyntheticEvent,
} from 'react-native';
import type { DownloadMode, CacheStrategy, StreamingSessionOptions } from './types';
import { serializeStreamOptions } from './MediaCache';

export interface StreamingVideoSource {
  key: string;
  url: string;
  downloadMode?: DownloadMode;
  cacheStrategy?: CacheStrategy;
  mimeType?: string;
  /**
   * Full per-request cache options (ttl / tags / headers / priority / retry /
   * pinned / …) — the same `GetOptions` set used by the imperative
   * `createStreamingSession`. Makes the streamed video a first-class cache
   * entry. `resolveSignedUrl` can't cross the view boundary; resolve the URL in
   * JS and pass the resolved `url`.
   */
  options?: StreamingSessionOptions;
  /**
   * Per-call eviction granularity: `'chunk'` (reclaim individual chunks) or
   * `'video'` (evict the whole video). Empty/undefined inherits the cache-level
   * `videoChunking` default.
   */
  evictionGranularity?: 'chunk' | 'video';
}

export interface StreamingVideoHandle {
  seekTo(seconds: number): void;
  getBufferedRanges(): Promise<Array<{ start: number; end: number }>>;
  readonly totalSize: number;
}

export interface StreamingVideoProps {
  source: StreamingVideoSource;
  cacheInstanceId?: number;
  paused?: boolean;
  controls?: boolean;
  resizeMode?: 'contain' | 'cover' | 'stretch';
  style?: ViewStyle;
  onLoad?: (data: { duration: number }) => void;
  onProgress?: (data: {
    currentTime: number;
    playableDuration: number;
  }) => void;
  onEnd?: () => void;
  onPlaybackStateChanged?: (data: { isPlaying: boolean }) => void;
}

interface NativeProps {
  source: {
    key: string;
    url: string;
    downloadMode: string;
    cacheStrategy: string;
    streamOptionsJson?: string;
    evictionGranularity?: string;
  };
  cacheInstanceId: number;
  playbackMode: string;
  paused: boolean;
  controls: boolean;
  resizeMode: string;
  style?: ViewStyle;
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

const NativeCachedVideoView =
  requireNativeComponent<NativeProps>('CachedVideoView');

export const StreamingVideo = forwardRef<StreamingVideoHandle, StreamingVideoProps>(
  function StreamingVideo(
    {
      source,
      cacheInstanceId = 0,
      paused = false,
      controls = true,
      resizeMode = 'contain',
      style,
      onLoad,
      onProgress,
      onEnd,
      onPlaybackStateChanged,
    },
    ref,
  ) {
    const nativeRef = useRef<any>(null);

    const nativeSource = useRef(
      (() => {
        const cacheStrategy = source.cacheStrategy ?? 'cache-first';
        const { streamOptionsJson, evictionGranularity } = serializeStreamOptions(
          source.options,
          cacheStrategy,
        );
        return {
          key: source.key,
          url: source.url,
          downloadMode: source.downloadMode ?? 'progressive',
          cacheStrategy,
          ...(streamOptionsJson ? { streamOptionsJson } : {}),
          ...(evictionGranularity ?? source.evictionGranularity
            ? {
                evictionGranularity:
                  evictionGranularity ?? source.evictionGranularity,
              }
            : {}),
        };
      })(),
    ).current;

    useImperativeHandle(ref, () => ({
      seekTo(seconds: number) {
        const handle = findNodeHandle(nativeRef.current);
        if (handle != null) {
          UIManager.dispatchViewManagerCommand(handle, 'seekTo', [seconds]);
        }
      },
      async getBufferedRanges() {
        return [];
      },
      get totalSize() {
        return 0;
      },
    }));

    const handleLoad = useCallback(
      (e: NativeSyntheticEvent<{ duration: number }>) => {
        onLoad?.(e.nativeEvent);
      },
      [onLoad],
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

    return (
      <NativeCachedVideoView
        ref={nativeRef}
        source={nativeSource}
        cacheInstanceId={cacheInstanceId}
        playbackMode="stream"
        paused={paused}
        controls={controls}
        resizeMode={resizeMode}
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
