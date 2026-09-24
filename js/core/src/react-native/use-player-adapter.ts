/**
 * `usePlayerAdapter` - the one React Native hook that belongs to the JS engine.
 *
 * It takes the JS engine's cache - a `JsMediaCache`, or the core `MediaCache`
 * class behind one - rather than the React Native `MediaCache` interface, so it
 * cannot run over the C++ engine at all, and through `createPlayerAdapter` it
 * reaches the MSE session, the transmuxer and the adaptive player.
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
import type { MediaCache as CoreMediaCache } from "../media-cache.js";
import type { JsMediaCache } from "./js-media-cache.js";

/**
 * Hook that returns a player adapter for a video URL - a lower-level API for
 * streaming mode on the JS engine.
 */
export function usePlayerAdapter(
  cache: JsMediaCache | CoreMediaCache,
  url: string | null | undefined,
  config?: PlayerAdapterConfig,
): PlayerAdapter | null {
  const adapterRef = useRef<PlayerAdapter | null>(null);

  useEffect(() => {
    if (!url) return;
    const core = "_core" in cache ? cache._core : cache;

    // Dynamic import to avoid pulling in the adapter when unused
    import("./adapters/player-adapter.js").then(({ createPlayerAdapter }) => {
      const adapter = createPlayerAdapter(core, url, config);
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
