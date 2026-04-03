/**
 * Web implementation of CachedVideo — uses the centralized MsePlayer
 * from media-cache/video which handles fMP4 transmuxing, buffer-window
 * feeding, seek recovery, and stall detection automatically.
 *
 * On native (iOS/Android), Metro picks CachedVideo.native.tsx instead,
 * so this file (and its media-cache imports) are never bundled on native.
 */
import React, { createContext, forwardRef, useContext, useEffect, useImperativeHandle, useRef } from 'react';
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
  getBufferedRanges(): Promise<Array<{ start: number; end: number }>>;
  readonly totalSize: number;
}

export interface CachedVideoProps {
  source: CachedVideoSource;
  cacheInstanceId?: number;
  /**
   * MediaCache instance to use for video caching on web.
   * The video will use the cache's storage, fetcher, strategy, and
   * participate in its eviction policies.
   * When omitted, the cache is obtained from the nearest CacheProvider context.
   */
  cache?: any;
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

export const CachedVideo = forwardRef<CachedVideoHandle, CachedVideoProps>(function CachedVideo({
  source,
  cache: cacheProp,
  paused = false,
  controls = true,
  resizeMode = 'contain',
  style,
  onLoad,
  onProgress,
  onEnd,
  onPlaybackStateChanged,
}, ref) {
  const backend: any = useContext(BackendContext);
  const containerRef = useRef<HTMLDivElement | null>(null);
  const playerRef = useRef<any>(null);

  useImperativeHandle(ref, () => ({
    seekTo(seconds: number) {
      const player = playerRef.current;
      if (player?.video) {
        player.video.currentTime = seconds;
      }
    },
    async getBufferedRanges() {
      const player = playerRef.current;
      if (player?.getBufferedRanges) return player.getBufferedRanges();
      return [];
    },
    get totalSize() {
      return playerRef.current?.totalSize ?? 0;
    },
  }), []);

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
    const container = containerRef.current;
    if (!container) return;

    let destroyed = false;

    (async () => {
      try {
        const videoMod = await import('media-cache/video');
        const { createMsePlayer } = videoMod;

        // Resolve the MediaCache instance: prop > context backend's inner cache
        const resolvedCache: any =
          cacheProp ??
          backend?.inner ??
          null;

        if (!resolvedCache) {
          console.error(
            'CachedVideo (web): No MediaCache instance available. ' +
              'Either pass a `cache` prop or wrap your app with ' +
              '<CacheProvider value={backend}> from media-cache/react-native.',
          );
          const fallback = document.createElement('video');
          fallback.src = sourceRef.current.url;
          fallback.controls = controls;
          fallback.autoplay = !paused;
          fallback.playsInline = true;
          fallback.style.width = '100%';
          fallback.style.height = '100%';
          fallback.style.backgroundColor = '#000';
          container.appendChild(fallback);
          return;
        }

        if (destroyed) return;

        const mimeType =
          sourceRef.current.mimeType ?? 'video/mp4; codecs="avc1.42E01E"';

        const player = createMsePlayer({
          url: sourceRef.current.url,
          cache: resolvedCache,
          mimeType,
          cacheKey: sourceRef.current.key,
        });

        playerRef.current = player;

        const objectFit = RESIZE_MODE_TO_OBJECT_FIT[resizeMode] ?? 'contain';
        player.video.controls = controls;
        player.video.autoplay = !paused;
        player.video.style.objectFit = objectFit;

        player.on((evt: any) => {
          switch (evt.type) {
            case 'timeupdate':
              onProgressRef.current?.({
                currentTime: evt.currentTime,
                playableDuration: evt.duration,
              });
              if (evt.duration > 0 && !onLoadRef.current) break;
              break;
            case 'playing':
              onPlaybackStateRef.current?.({ isPlaying: true });
              break;
            case 'pause':
              onPlaybackStateRef.current?.({ isPlaying: false });
              break;
            case 'ended':
              onEndRef.current?.();
              break;
            case 'complete':
              onEndRef.current?.();
              break;
          }
        });

        // Fire onLoad when metadata is available
        player.video.addEventListener('loadedmetadata', () => {
          onLoadRef.current?.({ duration: player.video.duration });
        });

        container.appendChild(player.video);

        if (!paused) {
          player.play().catch(() => {});
        }
      } catch {
        if (!destroyed && containerRef.current) {
          const fallback = document.createElement('video');
          fallback.src = sourceRef.current.url;
          fallback.controls = controls;
          fallback.autoplay = !paused;
          fallback.playsInline = true;
          fallback.style.width = '100%';
          fallback.style.height = '100%';
          fallback.style.backgroundColor = '#000';
          containerRef.current.appendChild(fallback);
        }
      }
    })();

    return () => {
      destroyed = true;
      playerRef.current?.destroy?.();
      playerRef.current = null;
      if (container) container.innerHTML = '';
    };
  }, [source.key, source.url, backend, cacheProp, controls, resizeMode, paused]);

  useEffect(() => {
    const player = playerRef.current;
    if (!player) return;
    if (paused) {
      player.pause();
    } else {
      player.play().catch(() => {});
    }
  }, [paused]);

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
