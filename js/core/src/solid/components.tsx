/** @jsxImportSource solid-js */
import { Show, For, splitProps, onMount } from "solid-js";
import type { JSX } from "solid-js";
import type { CacheRequestOptions } from "../types.js";
import { createCachedMedia } from "./use-cached-media.js";
import { createCachedVideo } from "./use-cached-video.js";
import { createVideoStream, type VideoStreamOptions } from "./use-video-stream.js";

// ─── CachedImage ────────────────────────────────────────────

export interface CachedImageProps
  extends Omit<JSX.ImgHTMLAttributes<HTMLImageElement>, "src"> {
  source: { uri: string };
  cache?: CacheRequestOptions;
  fallback?: JSX.Element;
}

/**
 * Drop-in `<img>` replacement that serves images through MediaCache.
 *
 * ```tsx
 * <CachedImage source={{ uri: "https://..." }} alt="photo" />
 * ```
 */
export function CachedImage(props: CachedImageProps) {
  const [local, imgProps] = splitProps(props, ["source", "cache", "fallback"]);
  const media = createCachedMedia(() => local.source.uri, local.cache);

  return (
    <Show when={!media().loading && !media().error && media().src} fallback={local.fallback}>
      <img src={media().src!} {...imgProps} />
    </Show>
  );
}

// ─── CachedVideo ────────────────────────────────────────────

export interface CachedVideoProps
  extends Omit<JSX.VideoHTMLAttributes<HTMLVideoElement>, "src"> {
  source: { uri: string };
  cache?: CacheRequestOptions;
  fallback?: JSX.Element;
  ref?: HTMLVideoElement | ((el: HTMLVideoElement) => void);
}

/**
 * Drop-in `<video>` replacement that serves video through MediaCache.
 *
 * ```tsx
 * <CachedVideo source={{ uri: "https://..." }} controls />
 * ```
 */
export function CachedVideo(props: CachedVideoProps) {
  const [local, videoProps] = splitProps(props, ["source", "cache", "fallback"]);
  const video = createCachedVideo(() => local.source.uri, local.cache);

  return (
    <Show when={!video().loading && !video().error && video().src} fallback={local.fallback}>
      <video src={video().src!} {...videoProps} />
    </Show>
  );
}

// ─── StreamingVideo ─────────────────────────────────────────

export interface StreamingVideoProps
  extends Omit<JSX.VideoHTMLAttributes<HTMLVideoElement>, "src"> {
  source: { uri: string };
  /** Streaming options. `mimeType` is required for MSE. */
  options: VideoStreamOptions;
  fallback?: JSX.Element;
}

/**
 * Drop-in `<video>` for the streaming tier (stream-while-cache). Backed by
 * `createVideoStream` / `cache.stream()`. Use `<CachedVideo>` for
 * download-then-play.
 *
 * ```tsx
 * <StreamingVideo
 *   source={{ uri: "/api/media/clip.webm" }}
 *   options={{ mimeType: 'video/webm; codecs="vp9"' }}
 *   controls
 * />
 * ```
 */
export function StreamingVideo(props: StreamingVideoProps) {
  const [local, videoProps] = splitProps(props, [
    "source",
    "options",
    "fallback",
  ]);
  const stream = createVideoStream(() => local.source.uri, local.options);
  let videoEl: HTMLVideoElement | undefined;

  onMount(() => {
    if (videoEl) stream.attachTo(videoEl);
  });

  return (
    <Show
      when={!stream.state().error || !local.fallback}
      fallback={local.fallback}
    >
      <video ref={videoEl} {...videoProps} />
    </Show>
  );
}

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
  timeline: TimelineRange[];
  durationSeconds: number;
  currentTimeSeconds?: number;
  height?: number;
  trackColor?: string;
  bufferedColor?: string;
  completeColor?: string;
  playheadColor?: string;
  class?: string;
  style?: JSX.CSSProperties;
}

/**
 * Renders a YouTube-style buffer bar showing cached byte ranges mapped to
 * video timeline positions. Pure presentational - it subscribes to nothing;
 * you build `timeline` from the stream's cached byte ranges.
 *
 * Get the ranges from `createVideoStream`'s `onProgress` (`cacheProgress`)
 * callback (or `stream.handle()?.getBufferedRanges()`), then map them with
 * `mapBytesToTimeline()` from `media-cache/video`:
 *
 * ```tsx
 * import { createVideoStream, CacheBufferBar, type TimelineRange } from "media-cache/solid";
 * import { mapBytesToTimeline } from "media-cache/video";
 *
 * const [timeline, setTimeline] = createSignal<TimelineRange[]>([]);
 * let videoEl!: HTMLVideoElement;
 * const stream = createVideoStream(() => url, {
 *   mimeType: 'video/mp4; codecs="avc1.42E01E"',
 *   onProgress: (e) => {
 *     const dur = (videoEl?.duration ?? 0) * 1000;
 *     if (dur > 0 && e.totalSize > 0) setTimeline(mapBytesToTimeline(e.ranges, e.totalSize, dur));
 *   },
 * });
 *
 * <CacheBufferBar timeline={timeline()} durationSeconds={(videoEl?.duration ?? 0) * 1000} />
 * ```
 */
export function CacheBufferBar(props: CacheBufferBarProps) {
  const height = () => props.height ?? 4;
  const trackColor = () => props.trackColor ?? "#333";
  const bufferedColor = () => props.bufferedColor ?? "#aaa";
  const completeColor = () => props.completeColor ?? bufferedColor();
  const playheadColor = () => props.playheadColor ?? "#fff";

  return (
    <Show when={props.durationSeconds > 0}>
      <div
        class={props.class}
        style={{
          position: "relative",
          height: `${height()}px`,
          "background-color": trackColor(),
          "border-radius": `${height() / 2}px`,
          overflow: "hidden",
          ...props.style,
        }}
      >
        <For each={props.timeline}>
          {(range) => {
            const left = () => (range.fromSeconds / props.durationSeconds) * 100;
            const width = () => ((range.toSeconds - range.fromSeconds) / props.durationSeconds) * 100;

            return (
              <div
                style={{
                  position: "absolute",
                  left: `${left()}%`,
                  width: `${width()}%`,
                  height: "100%",
                  "background-color": range.complete ? completeColor() : bufferedColor(),
                }}
              />
            );
          }}
        </For>

        <Show when={props.currentTimeSeconds != null && props.currentTimeSeconds! >= 0}>
          <div
            style={{
              position: "absolute",
              left: `${(props.currentTimeSeconds! / props.durationSeconds) * 100}%`,
              top: "0",
              width: "2px",
              height: "100%",
              "background-color": playheadColor(),
              transform: "translateX(-1px)",
              "z-index": 1,
            }}
          />
        </Show>
      </div>
    </Show>
  );
}
