import type { MediaCache } from "media-cache-core";
import type { PlayerAdapter, PlayerAdapterConfig } from "../types.js";
import { createPlayerAdapter } from "./player-adapter.js";

/**
 * Creates a player adapter pre-configured for react-native-video.
 *
 * Usage (full-file mode):
 * ```tsx
 * const adapter = createRNVideoAdapter(cache, videoUrl);
 *
 * <Video
 *   source={{ uri: adapter.getStreamUri() }}
 *   onProgress={({ currentTime }) => adapter.onPlay(currentTime * 1000)}
 *   onSeek={({ seekTime }) => adapter.onSeek(seekTime * 1000)}
 *   onEnd={() => adapter.onPlaybackEnd()}
 *   onError={(e) => adapter.onError(e)}
 * />
 * ```
 *
 * Usage (streaming mode — progressive download with real-time buffer events):
 * ```tsx
 * const adapter = createRNVideoAdapter(cache, videoUrl, { streaming: true });
 *
 * adapter.on("bufferProgress", (e) => {
 *   console.log(`${(e.bufferedPercent * 100).toFixed(0)}% buffered`);
 * });
 * adapter.on("seekReady", (e) => {
 *   console.log(`Seek to ${e.timeMs}ms ready`);
 * });
 * ```
 */
export function createRNVideoAdapter(
  cache: MediaCache,
  url: string,
  config?: PlayerAdapterConfig
): PlayerAdapter {
  return createPlayerAdapter(cache, url, {
    prefetchWindow: 10_000,
    pauseDownloadOnPause: true,
    ...config,
  });
}
