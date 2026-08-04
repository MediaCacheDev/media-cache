/**
 * Cross-platform playback props shared by `<CachedVideo>` and `<StreamingVideo>`.
 *
 * The JS core declares the same props for its web components
 * (`js/core/src/react-native/video-playback.ts`) rather than importing them
 * from here, because a react-native-web app installs that package alone. The
 * conformance test in `__tests__` asserts the two do not drift.
 *
 * These are *playback* concerns (volume, mute, loop, …) — orthogonal to the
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
   * Escape hatch — arbitrary properties assigned onto the underlying
   * `<video>` element (e.g. `crossOrigin`, `disablePictureInPicture`).
   * **Web only.**
   */
  videoProps?: Record<string, unknown>;
}
