/**
 * Web implementation of CachedVideo — uses MSE via media-cache's
 * createVideoSession with storage from the app-wide CacheProvider.
 *
 * On native (iOS/Android), Metro picks CachedVideo.native.tsx instead,
 * so this file (and its media-cache imports) are never bundled on native.
 */
import React, { createContext, useContext, useEffect, useRef } from 'react';
import {
  StyleSheet,
  View,
  type ViewStyle,
} from 'react-native';
import type { PrefetchStrategy, CacheStrategy } from './types';

export interface CachedVideoSource {
  key: string;
  url: string;
  prefetchStrategy?: PrefetchStrategy;
  cacheStrategy?: CacheStrategy;
  /** MIME type for MSE on web (e.g. 'video/mp4; codecs="avc1.42E01E"'). Ignored on native. */
  mimeType?: string;
}

export interface CachedVideoHandle {
  seekTo(seconds: number): void;
}

export interface CachedVideoProps {
  source: CachedVideoSource;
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

const RESIZE_MODE_TO_OBJECT_FIT: Record<string, string> = {
  contain: 'contain',
  cover: 'cover',
  stretch: 'fill',
};

let BackendContext: React.Context<any>;
try {
  const rnPkg = require('media-cache/react-native');
  BackendContext = rnPkg.CacheBackendContext;
} catch {
  BackendContext = createContext(null);
}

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
  const backend: any = useContext(BackendContext);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const sessionRef = useRef<any>(null);
  const progressTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const sourceRef = useRef(source);
  sourceRef.current = source;

  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  const onProgressRef = useRef(onProgress);
  onProgressRef.current = onProgress;
  const onEndRef = useRef(onEnd);
  onEndRef.current = onEnd;
  const onPlaybackStateRef = useRef(onPlaybackStateChanged);
  onPlaybackStateRef.current = onPlaybackStateChanged;

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let destroyed = false;

    (async () => {
      try {
        const videoMod = await import('media-cache/video');
        const { createVideoSession } = videoMod;

        let storage: any =
          backend?.inner?.storage ?? backend?.inner?._storage ?? null;

        if (!storage) {
          const mediaCache = await import('media-cache');
          storage = new mediaCache.MemoryStorageAdapter();
          console.warn(
            'CachedVideo (web): No CacheProvider found or backend has no storage. ' +
              'Wrap your app with <CacheProvider value={cache}> from media-cache/react-native. ' +
              'Falling back to ephemeral MemoryStorageAdapter.',
          );
        }

        if (destroyed) return;

        const mimeType =
          sourceRef.current.mimeType ?? 'video/mp4; codecs="avc1.42E01E"';

        if (
          typeof MediaSource === 'undefined' ||
          !MediaSource.isTypeSupported(mimeType)
        ) {
          video.src = sourceRef.current.url;
          return;
        }

        const vs = createVideoSession(sourceRef.current.url, {
          storage,
          mimeType,
          cacheKey: sourceRef.current.key,
        });

        sessionRef.current = vs;

        vs.on('complete', () => {
          onEndRef.current?.();
        });

        await vs.attachTo(video);
        vs.startCaching();
      } catch {
        if (!destroyed && videoRef.current) {
          videoRef.current.src = sourceRef.current.url;
        }
      }
    })();

    const handleLoadedMetadata = () => {
      onLoadRef.current?.({ duration: video.duration });
    };

    const handleEnded = () => {
      onEndRef.current?.();
    };

    const handlePlay = () => {
      onPlaybackStateRef.current?.({ isPlaying: true });
      sessionRef.current?.onPlay?.();
    };

    const handlePause = () => {
      onPlaybackStateRef.current?.({ isPlaying: false });
      sessionRef.current?.onPause?.();
    };

    const handleSeeked = () => {
      sessionRef.current?.onSeek?.(video.currentTime * 1000);
    };

    video.addEventListener('loadedmetadata', handleLoadedMetadata);
    video.addEventListener('ended', handleEnded);
    video.addEventListener('play', handlePlay);
    video.addEventListener('pause', handlePause);
    video.addEventListener('seeked', handleSeeked);

    progressTimerRef.current = setInterval(() => {
      if (!video.paused && video.duration > 0) {
        const bufferedEnd =
          video.buffered.length > 0
            ? video.buffered.end(video.buffered.length - 1)
            : 0;
        onProgressRef.current?.({
          currentTime: video.currentTime,
          playableDuration: bufferedEnd,
        });
      }
    }, 250);

    return () => {
      destroyed = true;
      if (progressTimerRef.current) {
        clearInterval(progressTimerRef.current);
        progressTimerRef.current = null;
      }
      video.removeEventListener('loadedmetadata', handleLoadedMetadata);
      video.removeEventListener('ended', handleEnded);
      video.removeEventListener('play', handlePlay);
      video.removeEventListener('pause', handlePause);
      video.removeEventListener('seeked', handleSeeked);
      sessionRef.current?.destroy?.();
      sessionRef.current = null;
    };
  }, [source.key, source.url, backend]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (paused) {
      video.pause();
    } else {
      video.play().catch(() => {});
    }
  }, [paused]);

  const objectFit = RESIZE_MODE_TO_OBJECT_FIT[resizeMode] ?? 'contain';

  const videoElement = React.createElement('video', {
    ref: videoRef,
    controls,
    autoPlay: !paused,
    playsInline: true,
    style: {
      width: '100%',
      height: '100%',
      objectFit,
      backgroundColor: '#000',
    },
  });

  return (
    <View style={[styles.default, style]}>{videoElement}</View>
  );
}

const styles = StyleSheet.create({
  default: {
    backgroundColor: '#000',
  },
});
