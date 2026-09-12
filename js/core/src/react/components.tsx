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

/**
 * One cached span on the video timeline, as produced by `mapBytesToTimeline()`.
 *
 * Was `{ startMs, endMs }` under the name `TimeRange`, which collided with the
 * request-side `TimeRange` on the package root.
 */
export interface TimelineRange {
  /** Start position in the video (seconds). */
  fromSeconds: number;
  /** End position in the video (seconds). */
  toSeconds: number;
  /** Proportion of total duration covered by this range (0-1). */
  percent: number;
  /** True if the entire range is fully cached with no gaps. */
  complete: boolean;
}

export interface CacheBufferBarProps {
  /**
   * Timeline ranges to render. Derive these from the stream's cached byte
   * ranges via `mapBytesToTimeline()` (`media-cache/video`) — see the usage
   * example below. `CacheBufferBar` itself subscribes to nothing.
   */
  timeline: TimelineRange[];
  /** Total video duration in seconds. Required for positioning. */
  durationSeconds: number;
  /** Current playback position in seconds (renders the playhead). */
  currentTimeSeconds?: number;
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
 * Renders a YouTube-style buffer bar showing cached byte ranges mapped to
 * video timeline positions. This is a **pure presentational** component — it
 * subscribes to nothing. You feed it a `timeline`, which you build from the
 * stream's cached byte ranges.
 *
 * The byte ranges come from `useVideoStream`'s `onProgress` (`cacheProgress`)
 * callback (or `handle.getBufferedRanges()`); map them to timeline positions
 * with `mapBytesToTimeline()` from `media-cache/video`:
 *
 * ```tsx
 * import { useVideoStream, CacheBufferBar, type TimelineRange } from "media-cache/react";
 * import { mapBytesToTimeline } from "media-cache/video";
 *
 * function Player({ url }: { url: string }) {
 *   const videoEl = useRef<HTMLVideoElement | null>(null);
 *   const [timeline, setTimeline] = useState<TimelineRange[]>([]);
 *   const [durationSeconds, setDurationSeconds] = useState(0);
 *   const [currentSeconds, setCurrentSeconds] = useState(0);
 *
 *   const stream = useVideoStream(url, {
 *     mimeType: 'video/mp4; codecs="avc1.42E01E"',
 *     // Opt-in: this is the only way to receive cached byte ranges.
 *     onProgress: (e) => {
 *       const dur = (videoEl.current?.duration ?? 0) * 1000;
 *       if (dur > 0 && e.totalSize > 0) {
 *         setTimeline(mapBytesToTimeline(e.ranges, e.totalSize, dur));
 *       }
 *     },
 *   });
 *
 *   return (
 *     <>
 *       <video
 *         ref={(el) => { videoEl.current = el; stream.videoRef(el); }}
 *         controls
 *         onLoadedMetadata={(ev) => setDurationSeconds(ev.currentTarget.duration)}
 *         onTimeUpdate={(ev) => setCurrentSeconds(ev.currentTarget.currentTime)}
 *       />
 *       <CacheBufferBar timeline={timeline} durationSeconds={durationSeconds} currentTimeSeconds={currentSeconds} />
 *     </>
 *   );
 * }
 * ```
 */
export function CacheBufferBar({
  timeline,
  durationSeconds,
  currentTimeSeconds,
  height = 4,
  trackColor = "#333",
  bufferedColor = "#aaa",
  completeColor,
  playheadColor = "#fff",
  className,
  style,
}: CacheBufferBarProps) {
  if (durationSeconds <= 0) return null;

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
        const left = (range.fromSeconds / durationSeconds) * 100;
        const width = ((range.toSeconds - range.fromSeconds) / durationSeconds) * 100;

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

      {currentTimeSeconds != null && currentTimeSeconds >= 0 && (
        <div
          style={{
            position: "absolute",
            left: `${(currentTimeSeconds / durationSeconds) * 100}%`,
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
