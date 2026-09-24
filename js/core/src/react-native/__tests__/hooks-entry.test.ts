/**
 * `media-cache/react-native/hooks` against `media-cache/react-native`.
 *
 * The subpath exists so an app on the C++ engine can take the reactive layer
 * without the JavaScript one (docs/react-native-core-peer-dependency.md §15.7).
 * Two things have to hold for that to be safe, and neither is visible in a
 * diff: every name it exports must be the *same object* the full entry exports,
 * or an app mixing the paths gets two of something stateful; and the engine
 * must stay out.
 *
 * `scripts/check_entry_graphs.mjs` checks the second property where it really
 * counts - the built bundle. This checks both at source level, which is faster
 * and runs on every test.
 */
import { describe, it, expect } from "vitest";
import * as hooksEntry from "../hooks-entry.js";
import * as fullEntry from "../index.js";

describe("react-native/hooks subpath", () => {
  it("exports nothing the full entry does not", () => {
    const missing = Object.keys(hooksEntry).filter((name) => !(name in fullEntry));
    expect(missing).toEqual([]);
  });

  it("exports the same objects, not copies", () => {
    for (const name of Object.keys(hooksEntry)) {
      expect(
        (hooksEntry as Record<string, unknown>)[name],
        `${name} differs between the two entries`,
      ).toBe((fullEntry as Record<string, unknown>)[name]);
    }
  });

  it("shares the provider and the store registry", () => {
    // The two an app is most likely to reach from both paths, and the two that
    // would fail silently: a second context means a provider nothing reads, a
    // second registry means two answers from useCacheState().
    expect(hooksEntry.CacheBackendContext).toBe(fullEntry.CacheBackendContext);
    expect(hooksEntry.CacheProvider).toBe(fullEntry.CacheProvider);
    expect(hooksEntry.getOrCreateDefaultBackendStore).toBe(
      fullEntry.getOrCreateDefaultBackendStore,
    );
  });

  it("leaves out the JS engine's surface", () => {
    // Names, not modules: a re-export of any of these is a static edge to
    // the core `MediaCache` class, which is the whole thing the entry avoids.
    for (const name of [
      "createJSBackend",
      "JsMediaCache",
      "JsBackend",
      "usePlayerAdapter",
      "BlobUtilStorageAdapter",
      "RNFSStorageAdapter",
      "ExpoStorageAdapter",
      "resolvePlatformStorage",
      "CachedVideo",
      "StreamingVideo",
      "setupWebServiceWorker",
    ]) {
      expect(hooksEntry, `${name} would pull the JS engine in`).not.toHaveProperty(name);
    }
  });

  it("still covers what an app needs to start up and subscribe", () => {
    for (const name of [
      "createReactNativeCache",
      "CacheProvider",
      "useCacheBackend",
      "useCachedMedia",
      "useCacheState",
      "createBackendCacheStore",
      "createReduxBinding",
      "CacheBufferBar",
    ]) {
      expect(hooksEntry).toHaveProperty(name);
    }
  });
});
