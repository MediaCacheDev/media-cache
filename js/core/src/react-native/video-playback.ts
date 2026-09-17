import type { ByteRange } from "../types.js";

/**
 * Cross-platform playback props shared by `<CachedVideo>` and `<StreamingVideo>`.
 *
 * Declared in both React Native packages: the components are per engine, but
 * the props they take must not be, or an app could not move a `<CachedVideo>`
 * between the JS and C++ cores. `js/react-native/src/video-playback.ts` holds
 * the native half and `backend-conformance.test.ts` in that package asserts the
 * two stay compatible.
 *
 * These are *playback* concerns (volume, mute, loop, …) - orthogonal to the
 * cache/streaming options (prefetch, fetch-ahead, downloadMode). The
 * cross-platform fields (`muted` / `loop` / `volume` / `rate`) map to both the
 * web `<video>` element and the native player (ExoPlayer / AVPlayer). The
 * remaining fields are web-only and ignored on native (where they have no
 * equivalent or are handled by the cache layer).
 */
export interface VideoPlaybackProps {
  /** Mute audio. Required by browsers for autoplay-with-sound policies. */
  muted?: boolean;
  /** Loop playback when it reaches the end. */
  loop?: boolean;
  /** Audio volume, 0..1. */
  volume?: number;
  /** Playback speed multiplier (1 = normal). */
  rate?: number;
  /** Poster image shown before the first frame. **Web only.** */
  poster?: string;
  /** Play inline rather than fullscreen on mobile web. Defaults `true`. **Web only.** */
  playsInline?: boolean;
  /** Browser preload hint. **Web only.** */
  preload?: 'none' | 'metadata' | 'auto';
  /**
   * Escape hatch - arbitrary properties assigned onto the underlying
   * `<video>` element (e.g. `crossOrigin`, `disablePictureInPicture`).
   * **Web only.**
   */
  videoProps?: Record<string, unknown>;
}

/**
 * **Cache** progress for a video - how much of the file is on disk, not where
 * the playhead is. Reported by `<CachedVideo onCacheProgress>` and
 * `<StreamingVideo onCacheProgress>`, and shaped for `mapBytesToTimeline()` +
 * `<CacheBufferBar>`. Identical on the native binding, so a handler written
 * once works on both engines.
 */
export interface VideoCacheProgressEvent {
  cachedBytes: number;
  totalSize: number;
  /** Cached percentage (0–100). */
  percent: number;
  ranges: ByteRange[];
}

/**
 * Apply {@link VideoPlaybackProps} to a web `<video>` element. Call this before
 * `video.play()` so `muted` is in place for autoplay policies. No-op for unset
 * fields so it composes with the element's existing defaults.
 */
export function applyWebPlaybackProps(
  video: HTMLVideoElement,
  p: VideoPlaybackProps,
): void {
  if (p.muted != null) video.muted = p.muted;
  if (p.loop != null) video.loop = p.loop;
  if (p.volume != null) video.volume = Math.max(0, Math.min(1, p.volume));
  if (p.rate != null) video.playbackRate = p.rate;
  if (p.poster != null) video.poster = p.poster;
  if (p.preload != null) video.preload = p.preload;
  if (p.playsInline === false) {
    video.playsInline = false;
    video.removeAttribute('playsinline');
  }
  if (p.videoProps) {
    for (const [k, v] of Object.entries(p.videoProps)) {
      try {
        (video as unknown as Record<string, unknown>)[k] = v;
      } catch {
        /* read-only / unknown attribute - ignore */
      }
    }
  }
}
