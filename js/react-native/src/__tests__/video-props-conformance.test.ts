/**
 * `<CachedVideo>` and `<StreamingVideo>` are implemented once per engine - the
 * DOM players in `media-cache/react-native`, the ExoPlayer / AVPlayer views
 * here (docs/react-native-core-peer-dependency.md §11). An app that ships both
 * writes the JSX once and lets Metro pick, so the props have to mean the same
 * thing on both sides, and nothing at build time would notice if they stopped:
 * the two packages never import each other.
 *
 * Here in the monorepo both exist, so this file pins the shared surface. The
 * assertions are checked by `make build-bridges-web` (tsc over `src/`); the
 * runtime test is a placeholder so vitest reports the file.
 *
 * Two fields are deliberately excluded, and only these two:
 *
 *   `options` - each side takes its own engine's request bag. The names of
 *     everything both engines can do (`prefetchBytes`, `fetchAheadSeconds`,
 *     `downloadMode`, `videoEvictionMode`, `bitrate`, ttl/tags/priority…)
 *     are the same in `StreamOptions` and `StreamingSessionOptions`; what
 *     differs is the tail each engine alone supports, which is the point of
 *     having two.
 *   `cache` - web-only escape hatch for passing a cache instance directly.
 *     Native resolves through the provider or `cacheInstanceId`.
 */
import { describe, it, expect } from "vitest";

import type * as Core from "media-cache/react-native";
import type * as Native from "../index";

type Mutual<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type Assert<T extends true> = T;

/** The fields both engines implement, which is everything but the two above. */
type Shared<T> = Omit<T, "options" | "cache">;

/** As {@link Shared}, minus `source` - which carries its own `options`, so it
 *  is asserted separately below. */
type SharedProps<T> = Omit<T, "options" | "cache" | "source">;

// ── The pieces that must match exactly ──────────────────────────────────────

type _Playback = Assert<Mutual<Core.VideoPlaybackProps, Native.VideoPlaybackProps>>;
type _Progress = Assert<
  Mutual<Core.VideoCacheProgressEvent, Native.VideoCacheProgressEvent>
>;

// ── CachedVideo ─────────────────────────────────────────────────────────────

type _CachedSource = Assert<
  Mutual<Shared<Core.CachedVideoSource>, Shared<Native.CachedVideoSource>>
>;
type _CachedProps = Assert<
  Mutual<SharedProps<Core.CachedVideoProps>, SharedProps<Native.CachedVideoProps>>
>;
type _CachedHandle = Assert<Mutual<Core.CachedVideoHandle, Native.CachedVideoHandle>>;

// ── StreamingVideo ──────────────────────────────────────────────────────────

type _StreamSource = Assert<
  Mutual<Shared<Core.StreamingVideoSource>, Shared<Native.StreamingVideoSource>>
>;
type _StreamProps = Assert<
  Mutual<SharedProps<Core.StreamingVideoProps>, SharedProps<Native.StreamingVideoProps>>
>;
type _StreamHandle = Assert<
  Mutual<Core.StreamingVideoHandle, Native.StreamingVideoHandle>
>;

// ── The buffer bar, which is the same file on both sides ────────────────────

type _BarProps = Assert<Mutual<Core.CacheBufferBarProps, Native.CacheBufferBarProps>>;
type _Timeline = Assert<Mutual<Core.TimelineRange, Native.TimelineRange>>;
type _Keyframe = Assert<Mutual<Core.KeyframeEntry, Native.KeyframeEntry>>;

// ── The Service Worker helpers, no-ops here and real in the core ────────────

type _SWOptions = Assert<
  Mutual<Core.WebServiceWorkerOptions, Native.WebServiceWorkerOptions>
>;
type _SWSetup = Assert<
  Mutual<typeof Core.setupWebServiceWorker, typeof Native.setupWebServiceWorker>
>;
type _SWActive = Assert<
  Mutual<typeof Core.isWebServiceWorkerActive, typeof Native.isWebServiceWorkerActive>
>;

describe("video component props", () => {
  it("match across the two engines (asserted at compile time)", () => {
    expect(true).toBe(true);
  });
});
