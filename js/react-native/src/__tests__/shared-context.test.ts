/**
 * `backend-context.ts` is generated into both packages
 * (docs/react-native-core-peer-dependency.md §15) and each copy calls
 * `createContext()`. Two contexts would mean a `<CacheProvider>` mounted from
 * `media-cache/react-native` is invisible to a `<CachedVideo>` from this
 * package — every video silently falling back to cache instance 0, with no
 * error to explain it. The copies dodge that by creating the context once and
 * keeping it on a global.
 *
 * That is an identity claim, and it is the one thing here a type cannot check,
 * so it is checked at runtime. Both packages exist in the monorepo, which is
 * the only place this can be observed.
 */
import { describe, it, expect } from "vitest";

import { CacheBackendContext as core, CacheProvider as coreProvider } from "media-cache/react-native";
import { CacheBackendContext as binding, CacheProvider as bindingProvider } from "../backend-context";

describe("shared backend context", () => {
  it("is one object across both packages, whichever loaded first", () => {
    expect(binding).toBe(core);
  });

  it("means either package's CacheProvider fills the other's context", () => {
    expect(bindingProvider).toBe(coreProvider);
    expect(bindingProvider).toBe(binding.Provider);
  });

  it("is parked on the global, which is what makes the copies agree", () => {
    const holder = globalThis as Record<string, unknown>;
    expect(holder.__MEDIA_CACHE_RN_BACKEND_CONTEXT__).toBe(binding);
  });
});
