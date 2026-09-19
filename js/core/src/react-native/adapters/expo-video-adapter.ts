import type { PlayerAdapter, PlayerAdapterConfig } from "../types.js";
import { createPlayerAdapter } from "./player-adapter.js";
import type { MediaCache } from "../../media-cache.js";

/**
 * Creates a player adapter pre-configured for expo-video.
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
