import type { MediaCache } from "../../types.js";
import type { PlayerAdapter, PlayerAdapterConfig } from "../types.js";
import { createPlayerAdapter } from "./player-adapter.js";

/**
 * Creates a player adapter pre-configured for react-native-video.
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
