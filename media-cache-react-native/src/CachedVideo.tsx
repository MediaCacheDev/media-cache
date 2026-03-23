import React, { useCallback, useRef } from 'react';
import {
  requireNativeComponent,
  StyleSheet,
  type ViewStyle,
  type NativeSyntheticEvent,
} from 'react-native';
import type { PrefetchStrategy } from './types';

export interface CachedVideoSource {
  key: string;
  url: string;
  prefetchStrategy?: PrefetchStrategy;
}

export interface CachedVideoProps {
  source: CachedVideoSource;
  paused?: boolean;
  controls?: boolean;
  resizeMode?: 'contain' | 'cover' | 'stretch';
  style?: ViewStyle;
  onLoad?: (data: { duration: number }) => void;
  onProgress?: (data: { currentTime: number; playableDuration: number }) => void;
  onEnd?: () => void;
  onPlaybackStateChanged?: (data: { isPlaying: boolean }) => void;
}

interface NativeProps {
  source: {
    key: string;
    url: string;
    prefetchStrategy: string;
  };
  paused: boolean;
  controls: boolean;
  resizeMode: string;
  style?: ViewStyle;
  onLoad?: (e: NativeSyntheticEvent<{ duration: number }>) => void;
  onProgress?: (
    e: NativeSyntheticEvent<{ currentTime: number; playableDuration: number }>,
  ) => void;
  onEnd?: (e: NativeSyntheticEvent<{}>) => void;
  onPlaybackStateChanged?: (
    e: NativeSyntheticEvent<{ isPlaying: boolean }>,
  ) => void;
}

const NativeCachedVideoView =
  requireNativeComponent<NativeProps>('CachedVideoView');

export function CachedVideo({
  source,
  paused = false,
  controls = true,
  resizeMode = 'contain',
  style,
  onLoad,
  onProgress,
  onEnd,
  onPlaybackStateChanged,
}: CachedVideoProps) {
  const nativeSource = useRef({
    key: source.key,
    url: source.url,
    prefetchStrategy: source.prefetchStrategy ?? 'progressive',
  }).current;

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
    (e: NativeSyntheticEvent<{}>) => {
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
      source={nativeSource}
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
}

const styles = StyleSheet.create({
  default: {
    backgroundColor: '#000',
  },
});
