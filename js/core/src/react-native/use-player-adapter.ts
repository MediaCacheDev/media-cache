/**
 * `usePlayerAdapter` - the one React Native hook that belongs to the JS engine.
 *
 * It takes a `MediaCache` rather than a `MediaCacheBackend`, so it cannot run
 * over the C++ engine at all, and through `createPlayerAdapter` it reaches the
 * MSE session, the transmuxer and the adaptive player.
 *
 * That is why it sits in its own file rather than in `./hooks.ts` beside the
 * two hooks that only need the backend interface. Metro does not tree-shake,
 * so a shared file is a shared bundle: `media-cache/react-native/hooks` exists
 * to give an app on the C++ engine the reactive layer without the JS one, and
 * one static edge from there to this file would undo it
 * (docs/react-native-core-peer-dependency.md §15.7).
 */
import { useEffect, useRef } from "react";
import type { PlayerAdapter, PlayerAdapterConfig } from "./types.js";

/**
 * Hook that returns a player adapter for a video URL.
 * Requires a `MediaCache` instance (from `JsBackend.inner`) - this is a
 * lower-level API for streaming mode with the JS backend.
 */
export function usePlayerAdapter(
  cache: import("../media-cache.js").MediaCache,
  url: string | null | undefined,
  config?: PlayerAdapterConfig,
): PlayerAdapter | null {
  const adapterRef = useRef<PlayerAdapter | null>(null);

  useEffect(() => {
    if (!url) return;

    // Dynamic import to avoid pulling in the adapter when unused
    import("./adapters/player-adapter.js").then(({ createPlayerAdapter }) => {
      const adapter = createPlayerAdapter(cache, url, config);
      adapterRef.current = adapter;
    });

    return () => {
      adapterRef.current?.destroy();
      adapterRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [url, cache]);

  return adapterRef.current;
}
