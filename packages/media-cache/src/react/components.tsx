import React from "react";
import type { CacheRequestOptions } from "../types.js";
import { useCachedMedia } from "./use-cached-media.js";
import { useCachedVideo } from "./use-cached-video.js";
import { useVideoStream, type VideoStreamOptions } from "./use-video-stream.js";

// ─── CachedImage ────────────────────────────────────────────

export interface CachedImageProps
  extends Omit<React.ImgHTMLAttributes<HTMLImageElement>, "src"> {
  source: { uri: string };
  cache?: CacheRequestOptions;
  fallback?: React.ReactNode;
}

/**
 * Drop-in `<img>` replacement that serves images through MediaCache.
 * Pass the remote URL via `source={{ uri }}` and optionally provide cache options.
 */
export function CachedImage({
  source,
  cache: cacheOptions,
  fallback,
  alt,
  ...imgProps
}: CachedImageProps) {
  const { src, loading, error } = useCachedMedia(source.uri, cacheOptions);

  if (loading || !src) {
    return fallback ? <>{fallback}</> : null;
  }

  if (error) {
    return fallback ? <>{fallback}</> : null;
  }

  return <img src={src} alt={alt} {...imgProps} />;
}

// ─── CachedVideo ────────────────────────────────────────────

export interface CachedVideoProps
  extends Omit<React.VideoHTMLAttributes<HTMLVideoElement>, "src"> {
  source: { uri: string };
  cache?: CacheRequestOptions;
  fallback?: React.ReactNode;
}

/**
 * Drop-in `<video>` replacement that serves video through MediaCache.
 * Pass the remote URL via `source={{ uri }}` and optionally provide cache options.
 */
export const CachedVideo = React.forwardRef<HTMLVideoElement, CachedVideoProps>(
  function CachedVideo(
    { source, cache: cacheOptions, fallback, ...videoProps },
    ref
  ) {
    const { src, loading, error } = useCachedVideo(
      source.uri,
      cacheOptions
    );

    if (loading || !src) {
      return fallback ? <>{fallback}</> : null;
    }

    if (error) {
      return fallback ? <>{fallback}</> : null;
    }

    return <video ref={ref} src={src} {...videoProps} />;
  }
);

// ─── StreamingVideo ─────────────────────────────────────────

export interface StreamingVideoProps
  extends Omit<React.VideoHTMLAttributes<HTMLVideoElement>, "src"> {
  source: { uri: string };
  /** Streaming options. `mimeType` is required for MSE. */
  options: VideoStreamOptions;
  fallback?: React.ReactNode;
}

/**
 * Drop-in `<video>` for the streaming tier (stream-while-cache). Backed by
 * `useVideoStream` / `cache.stream()` — MSE feed with the shared stall/seek
 * robustness layer. Use `<CachedVideo>` instead for download-then-play.
 *
 * ```tsx
 * <StreamingVideo
 *   source={{ uri: "/api/media/clip.webm" }}
 *   options={{ mimeType: 'video/webm; codecs="vp9"' }}
 *   controls
 * />
 * ```
 */
export const StreamingVideo = React.forwardRef<
  HTMLVideoElement,
  StreamingVideoProps
>(function StreamingVideo({ source, options, fallback, ...videoProps }, ref) {
  const stream = useVideoStream(source.uri, options);
  const attach = stream.videoRef;

  const setRef = React.useCallback(
    (el: HTMLVideoElement | null) => {
      attach(el);
      if (typeof ref === "function") ref(el);
      else if (ref)
        (ref as React.MutableRefObject<HTMLVideoElement | null>).current = el;
    },
    [attach, ref]
  );

  if (stream.error && fallback) {
    return <>{fallback}</>;
  }

  return <video ref={setRef} {...videoProps} />;
});

// ─── CacheBufferBar ─────────────────────────────────────────

export interface TimeRange {
  startMs: number;
  endMs: number;
  percent: number;
  complete: boolean;
}

export interface CacheBufferBarProps {
  /** Timeline ranges from useCachedVideo().bufferedTimeline or adapter events. */
  timeline: TimeRange[];
  /** Total video duration in milliseconds. Required for positioning. */
  durationMs: number;
  /** Current playback position in milliseconds (renders the playhead). */
  currentTimeMs?: number;
  /** Height of the bar in pixels. Defaults to 4. */
  height?: number;
  /** Background color for the track. Defaults to #333. */
  trackColor?: string;
  /** Color for cached ranges. Defaults to #aaa. */
  bufferedColor?: string;
  /** Color for fully cached ranges. Defaults to the bufferedColor. */
  completeColor?: string;
  /** Color for the playhead indicator. Defaults to #fff. */
  playheadColor?: string;
  /** Additional CSS class name. */
  className?: string;
  /** Additional inline styles for the container. */
  style?: React.CSSProperties;
}

/**
 * Renders a YouTube-style buffer bar showing cached byte ranges
 * mapped to video timeline positions.
 *
 * Usage:
 * ```tsx
 * const { bufferedTimeline } = useCachedVideo(cache, url, { streaming: true });
 *
 * <CacheBufferBar
 *   timeline={bufferedTimeline}
 *   durationMs={videoDurationMs}
 *   currentTimeMs={currentTime * 1000}
 * />
 * ```
 */
export function CacheBufferBar({
  timeline,
  durationMs,
  currentTimeMs,
  height = 4,
  trackColor = "#333",
  bufferedColor = "#aaa",
  completeColor,
  playheadColor = "#fff",
  className,
  style,
}: CacheBufferBarProps) {
  if (durationMs <= 0) return null;

  const resolvedCompleteColor = completeColor ?? bufferedColor;

  return (
    <div
      className={className}
      style={{
        position: "relative",
        height,
        backgroundColor: trackColor,
        borderRadius: height / 2,
        overflow: "hidden",
        ...style,
      }}
    >
      {timeline.map((range, i) => {
        const left = (range.startMs / durationMs) * 100;
        const width = ((range.endMs - range.startMs) / durationMs) * 100;

        return (
          <div
            key={i}
            style={{
              position: "absolute",
              left: `${left}%`,
              width: `${width}%`,
              height: "100%",
              backgroundColor: range.complete
                ? resolvedCompleteColor
                : bufferedColor,
            }}
          />
        );
      })}

      {currentTimeMs != null && currentTimeMs >= 0 && (
        <div
          style={{
            position: "absolute",
            left: `${(currentTimeMs / durationMs) * 100}%`,
            top: 0,
            width: 2,
            height: "100%",
            backgroundColor: playheadColor,
            transform: "translateX(-1px)",
            zIndex: 1,
          }}
        />
      )}
    </div>
  );
}
