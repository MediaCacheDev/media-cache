/** @jsxImportSource solid-js */
import { Show, For, splitProps } from "solid-js";
import type { JSX } from "solid-js";
import type { CacheRequestOptions } from "../types.js";
import { createCachedMedia } from "./use-cached-media.js";
import { createCachedVideo } from "./use-cached-video.js";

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
    <Show when={!media().loading && !media().error && media().uri} fallback={local.fallback}>
      <img src={media().uri!} {...imgProps} />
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
    <Show when={!video().loading && !video().error && video().streamUri} fallback={local.fallback}>
      <video src={video().streamUri!} {...videoProps} />
    </Show>
  );
}

// ─── CacheBufferBar ─────────────────────────────────────────

export interface TimeRange {
  startMs: number;
  endMs: number;
  percent: number;
  complete: boolean;
}

export interface CacheBufferBarProps {
  timeline: TimeRange[];
  durationMs: number;
  currentTimeMs?: number;
  height?: number;
  trackColor?: string;
  bufferedColor?: string;
  completeColor?: string;
  playheadColor?: string;
  class?: string;
  style?: JSX.CSSProperties;
}

/**
 * Renders a YouTube-style buffer bar showing cached byte ranges
 * mapped to video timeline positions.
 *
 * ```tsx
 * <CacheBufferBar
 *   timeline={bufferedTimeline()}
 *   durationMs={duration()}
 *   currentTimeMs={currentTime() * 1000}
 * />
 * ```
 */
export function CacheBufferBar(props: CacheBufferBarProps) {
  const height = () => props.height ?? 4;
  const trackColor = () => props.trackColor ?? "#333";
  const bufferedColor = () => props.bufferedColor ?? "#aaa";
  const completeColor = () => props.completeColor ?? bufferedColor();
  const playheadColor = () => props.playheadColor ?? "#fff";

  return (
    <Show when={props.durationMs > 0}>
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
            const left = () => (range.startMs / props.durationMs) * 100;
            const width = () => ((range.endMs - range.startMs) / props.durationMs) * 100;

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

        <Show when={props.currentTimeMs != null && props.currentTimeMs! >= 0}>
          <div
            style={{
              position: "absolute",
              left: `${(props.currentTimeMs! / props.durationMs) * 100}%`,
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
