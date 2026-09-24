/**
 * Verifies the web entry-point stub.
 *
 * On web (e.g. Expo Web under `react-native-web`, or any Vite/webpack
 * build that resolves the package's `"browser"` field), bundlers pick
 * `src/index.web.ts` instead of `src/index.ts`. The web stub:
 *
 *  1. **Imports succeed without side effects.** Pulling
 *     `NativeMediaCache` / `createNativeBackend` / `NativeBackend` into the
 *     bundle does not throw at module-load time - that's what makes
 *     per-platform factories work cross-platform without `Platform.OS`
 *     branching.
 *  2. **Calling them throws a clear, actionable error.** A user who
 *     mistakenly invokes `NativeMediaCache.create()` from a web execution
 *     context gets a migration message pointing at the
 *     `MediaCache.create({ web: () => ... })` shape. `MediaCache.create`
 *     itself is real here, and builds the `web` entry.
 *  3. **`createJSBackend` is not re-exported.** The JS engine ships in
 *     `media-cache/react-native` and is imported from there. Re-exporting
 *     it here would give the web entry a symbol the native entry cannot
 *     have - code would compile on web and fail on device - and would put
 *     the core into every native build. See
 *     docs/react-native-core-peer-dependency.md §10.
 *  4. **The web-only surface is forwarded from the core.** The DOM video
 *     components and the Service Worker helpers run on the JS engine, so
 *     they are implemented in `media-cache/react-native` and re-exported
 *     here - an app targeting device and web keeps importing components
 *     from one place. See docs/react-native-core-peer-dependency.md §11.
 */

import { describe, it, expect, vi } from "vitest";

import * as webEntry from "../index.web";
import type { MediaCache as MediaCacheShape } from "../backend-contract";

describe("media-cache-react-native - web entry stub", () => {
  describe("imports succeed", () => {
    it("imports createNativeBackend without throwing at module load", () => {
      expect(typeof webEntry.createNativeBackend).toBe("function");
    });

    it("imports NativeBackend class without throwing at module load", () => {
      expect(typeof webEntry.NativeBackend).toBe("function");
      expect(typeof webEntry.NativeBackend.create).toBe("function");
    });

    it("imports MediaCache.create - the real picker, not a stub", () => {
      expect(typeof webEntry.MediaCache.create).toBe("function");
    });

    it("imports serializeConfig without throwing at module load", () => {
      expect(typeof webEntry.serializeConfig).toBe("function");
    });

    it("does not re-export the JS engine - that lives in media-cache/react-native", () => {
      const surface = webEntry as Record<string, unknown>;
      expect(surface.createJSBackend).toBeUndefined();
      expect(surface.JsBackend).toBeUndefined();
      expect(surface.JsMediaCache).toBeUndefined();
    });

    it("exports setupWebServiceWorker / isWebServiceWorkerActive", () => {
      expect(typeof webEntry.setupWebServiceWorker).toBe("function");
      expect(typeof webEntry.isWebServiceWorkerActive).toBe("function");
    });

    it("forwards the video components from the core, so one import path serves both", () => {
      expect(webEntry.CachedVideo).toBeDefined();
      expect(webEntry.StreamingVideo).toBeDefined();
    });

    it("keeps the engine-free buffer bar local, since native needs it too", () => {
      expect(webEntry.CacheBufferBar).toBeDefined();
      expect(typeof webEntry.mapBytesToTimeline).toBe("function");
    });
  });

  describe("calls throw with actionable migration message", () => {
    it("createNativeBackend() rejects with a clear message", async () => {
      // The web stub's `createNativeBackend` takes no args at runtime;
      // cast to `any` to avoid TS error on the typed signature.
      const fn = webEntry.createNativeBackend as unknown as () => Promise<unknown>;
      await expect(fn()).rejects.toThrow(
        /createNativeBackend.*not available on web/,
      );
    });

    it("createNativeBackend() error includes the recommended pattern", async () => {
      const fn = webEntry.createNativeBackend as unknown as () => Promise<unknown>;
      await expect(fn()).rejects.toThrow(/MediaCache\.create/);
    });

    it("NativeBackend.create() rejects", async () => {
      await expect(webEntry.NativeBackend.create()).rejects.toThrow(
        /not available on web/,
      );
    });

    it("new NativeBackend() throws", () => {
      expect(() => new webEntry.NativeBackend()).toThrow(
        /not available on web/,
      );
    });

    it("NativeMediaCache.create() rejects", async () => {
      await expect(webEntry.NativeMediaCache.create()).rejects.toThrow(
        /not available on web/,
      );
    });
  });

  describe("MediaCache.create on web", () => {
    // The entry tags the platform "web" at load, so the picker needs no
    // `platform` to choose the web entry - and never touches the native one.
    it("builds the web entry and leaves the native factories alone", async () => {
      const web = { destroy: async () => {} } as unknown as MediaCacheShape;
      const ios = vi.fn(() => webEntry.NativeMediaCache.create());
      const cache = await webEntry.MediaCache.create({ ios, android: ios, web: () => web });
      expect(cache).toBe(web);
      expect(ios).not.toHaveBeenCalled();
    });

    it("serializeConfig() throws", () => {
      expect(() => webEntry.serializeConfig()).toThrow(/not available on web/);
    });
  });
});
