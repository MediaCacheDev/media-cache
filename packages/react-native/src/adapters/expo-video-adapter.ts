import type { MediaCache } from "media-cache-core";
import type { PlayerAdapter, PlayerAdapterConfig } from "../types.js";
import { createPlayerAdapter } from "./player-adapter.js";

/**
 * Creates a player adapter pre-configured for expo-video.
 *
 * Usage (full-file mode):
 * ```tsx
 * const adapter = createExpoVideoAdapter(cache, videoUrl);
 * const player = useVideoPlayer(adapter.getStreamUri());
 *
 * player.addListener("statusChange", (status) => {
 *   if (status.isPlaying) adapter.onPlay(status.positionMillis);
 *   if (status.didJustFinish) adapter.onPlaybackEnd();
 * });
 * ```
 *
 * Usage (streaming mode):
 * ```tsx
 * const adapter = createExpoVideoAdapter(cache, videoUrl, { streaming: true });
 *
 * adapter.on("bufferProgress", (e) => {
 *   console.log(`${(e.bufferedPercent * 100).toFixed(0)}% buffered`);
 * });
 * ```
 */
export function createExpoVideoAdapter(
  cache: MediaCache,
  url: string,
  config?: PlayerAdapterConfig
): PlayerAdapter {
  return createPlayerAdapter(cache, url, {
    prefetchWindow: 15_000,
    pauseDownloadOnPause: true,
    ...config,
  });
}
