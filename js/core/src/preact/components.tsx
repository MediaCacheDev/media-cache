/**
 * Preact components for MediaCache.
 *
 * Mirrors `media-cache/react`'s component surface - `<CachedImage>`,
 * `<CachedVideo>` (download-then-play), `<StreamingVideo>` (stream-while-cache),
 * and `<CacheBufferBar>`. These import `preact` / `preact/hooks` directly (like
 * the `with-*` HOCs) and resolve the cache from the nearest
 * `<MediaCacheProvider>`. Authored with `h(...)` (no JSX) so this file is
 * agnostic to the consumer's JSX pragma.
 */
import { h, type VNode as PreactVNode } from "preact";

import {
  useState as useStateHook,
  useEffect as useEffectHook,
  useRef as useRefHook,
  useCallback as useCallbackHook,
} from "preact/hooks";
import type { CacheRequestOptions } from "../types.js";
import type { PreactHooks } from "./types.js";
import { useMediaCacheContext } from "./with-media-cache.js";
import { useCachedMedia } from "./use-cached-media.js";
import { useCachedVideo } from "./use-cached-video.js";
import { useVideoStream, type VideoStreamOptions } from "./use-video-stream.js";

// Bind the runtime hooks once - components always run inside a function
// component, so the injectable-`PreactHooks` indirection is satisfied eagerly.
const HOOKS: PreactHooks = {
  useState: useStateHook,
  useEffect: useEffectHook,
  useRef: useRefHook,
  useCallback: useCallbackHook,
};

// ─── CachedImage ────────────────────────────────────────────

export interface CachedImageProps {
  source: { uri: string };
  cache?: CacheRequestOptions;
  fallback?: PreactVNode<any> | null;
  [prop: string]: unknown;
}

/**
 * Drop-in `<img>` replacement that serves images through MediaCache.
 *
 * ```tsx
 * <CachedImage source={{ uri: "https://..." }} alt="photo" />
 * ```
 */
export function CachedImage(props: CachedImageProps): PreactVNode<any> | null {
  const { source, cache: cacheOptions, fallback, ...imgProps } = props;
  const cache = useMediaCacheContext();
  const { src, loading, error } = useCachedMedia(
    cache,
    source.uri,
    cacheOptions,
    HOOKS,
  );

  if (loading || error || !src) {
    return (fallback ?? null) as PreactVNode<any> | null;
  }
  return h("img", { src, ...imgProps });
}

// ─── CachedVideo (download-then-play) ───────────────────────

export interface CachedVideoProps {
  source: { uri: string };
  cache?: CacheRequestOptions;
  fallback?: PreactVNode<any> | null;
  [prop: string]: unknown;
}

/**
 * Drop-in `<video>` for the simple tier (download-then-play). Backed by
 * `useCachedVideo` / `cache.get()`. For stream-while-cache, use
 * `<StreamingVideo>`.
 *
 * ```tsx
 * <CachedVideo source={{ uri: "https://..." }} controls />
 * ```
 */
export function CachedVideo(props: CachedVideoProps): PreactVNode<any> | null {
  const { source, cache: cacheOptions, fallback, ...videoProps } = props;
  const cache = useMediaCacheContext();
  const { src, loading, error } = useCachedVideo(
    cache,
    source.uri,
    cacheOptions,
    HOOKS,
  );

  if (loading || error || !src) {
    return (fallback ?? null) as PreactVNode<any> | null;
  }
  return h("video", { src, ...videoProps });
}

// ─── StreamingVideo (stream-while-cache) ────────────────────

export interface StreamingVideoProps {
  source: { uri: string };
  /** Streaming options. `mimeType` is required for MSE. */
  options: VideoStreamOptions;
  fallback?: PreactVNode<any> | null;
  [prop: string]: unknown;
}

/**
 * Drop-in `<video>` for the streaming tier (stream-while-cache). Backed by
 * `useVideoStream` / `cache.stream()`. For download-then-play, use
 * `<CachedVideo>`.
 *
 * ```tsx
 * <StreamingVideo
 *   source={{ uri: "/api/media/clip.webm" }}
 *   options={{ mimeType: 'video/webm; codecs="vp9"' }}
 *   controls
 * />
 * ```
 */
export function StreamingVideo(props: StreamingVideoProps): PreactVNode<any> | null {
  const { source, options, fallback, ...videoProps } = props;
  const cache = useMediaCacheContext();
  const stream = useVideoStream(cache, source.uri, options, HOOKS);

  if (stream.error && fallback != null) {
    return fallback as PreactVNode<any> | null;
  }
  return h("video", { ref: stream.videoRef, ...videoProps });
}

// ─── CacheBufferBar ─────────────────────────────────────────

/**
 * One cached span on the video timeline, as produced by `mapBytesToTimeline()`.
 */
export interface TimelineRange {
  /** Start position in the video (seconds). */
  fromSeconds: number;
  /** End position in the video (seconds). */
  toSeconds: number;
  percent: number;
  complete: boolean;
}

export interface CacheBufferBarProps {
  timeline: TimelineRange[];
  durationSeconds: number;
  currentTimeSeconds?: number;
  height?: number;
  trackColor?: string;
  bufferedColor?: string;
  completeColor?: string;
  playheadColor?: string;
  class?: string;
  style?: Record<string, string | number>;
}

/**
 * Renders a YouTube-style buffer bar showing cached byte ranges mapped to
 * video timeline positions.
 */
export function CacheBufferBar(props: CacheBufferBarProps): PreactVNode<any> | null {
  const {
    timeline,
    durationSeconds,
    currentTimeSeconds,
    height = 4,
    trackColor = "#333",
    bufferedColor = "#aaa",
    completeColor,
    playheadColor = "#fff",
    class: className,
    style,
  } = props;

  if (durationSeconds <= 0) return null;
  const resolvedCompleteColor = completeColor ?? bufferedColor;

  const children: PreactVNode<any>[] = timeline.map((range, i) => {
    const left = (range.fromSeconds / durationSeconds) * 100;
    const width = ((range.toSeconds - range.fromSeconds) / durationSeconds) * 100;
    return h("div", {
      key: i,
      style: {
        position: "absolute",
        left: `${left}%`,
        width: `${width}%`,
        height: "100%",
        backgroundColor: range.complete ? resolvedCompleteColor : bufferedColor,
      },
    });
  });

  if (currentTimeSeconds != null && currentTimeSeconds >= 0) {
    children.push(
      h("div", {
        style: {
          position: "absolute",
          left: `${(currentTimeSeconds / durationSeconds) * 100}%`,
          top: 0,
          width: 2,
          height: "100%",
          backgroundColor: playheadColor,
          transform: "translateX(-1px)",
          zIndex: 1,
        },
      }),
    );
  }

  return h(
    "div",
    {
      class: className,
      style: {
        position: "relative",
        height,
        backgroundColor: trackColor,
        borderRadius: height / 2,
        overflow: "hidden",
        ...style,
      },
    },
    children,
  );
}
