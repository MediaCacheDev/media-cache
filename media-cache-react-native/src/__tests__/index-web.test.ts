/**
 * Verifies the web entry-point stub.
 *
 * On web (e.g. Expo Web under `react-native-web`, or any Vite/webpack
 * build that resolves the package's `"browser"` field), bundlers pick
 * `src/index.web.ts` instead of `src/index.ts`. The web stub:
 *
 *  1. **Imports succeed without side effects.** Pulling
 *     `createNativeBackend` / `NativeBackend` / `MediaCache` into the
 *     bundle does not throw at module-load time — that's what makes
 *     factory-function backends work cross-platform without
 *     `Platform.OS` branching.
 *  2. **Calling them throws a clear, actionable error.** A user who
 *     mistakenly invokes `createNativeBackend()` from a web execution
 *     context gets a migration message pointing at the
 *     `createReactNativeCache({ backends: { web: () => ... } })` shape.
 *  3. **`createJSBackend` is re-exported.** Web users only need a
 *     single import path: `import { createNativeBackend, createJSBackend
 *     } from "media-cache-react-native"`.
 *  4. **Web-only helpers (`setupWebServiceWorker`,
 *     `isWebServiceWorkerActive`) are exported.** They live in
 *     `web-helpers.ts` which is shared with native (the SW-register
 *     dynamic import tree-shakes out of native bundles).
 */

import { describe, it, expect } from "vitest";

import * as webEntry from "../index.web";

describe("media-cache-react-native — web entry stub", () => {
  describe("imports succeed", () => {
    it("imports createNativeBackend without throwing at module load", () => {
      expect(typeof webEntry.createNativeBackend).toBe("function");
    });

    it("imports NativeBackend class without throwing at module load", () => {
      expect(typeof webEntry.NativeBackend).toBe("function");
      expect(typeof webEntry.NativeBackend.create).toBe("function");
    });

    it("imports MediaCache class without throwing at module load", () => {
      expect(typeof webEntry.MediaCache).toBe("function");
      expect(typeof webEntry.MediaCache.create).toBe("function");
    });

    it("imports serializeConfig without throwing at module load", () => {
      expect(typeof webEntry.serializeConfig).toBe("function");
    });

    it("re-exports createJSBackend from media-cache/react-native", () => {
      expect(typeof webEntry.createJSBackend).toBe("function");
      expect(typeof webEntry.JsBackend).toBe("function");
    });

    it("exports setupWebServiceWorker / isWebServiceWorkerActive", () => {
      expect(typeof webEntry.setupWebServiceWorker).toBe("function");
      expect(typeof webEntry.isWebServiceWorkerActive).toBe("function");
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
      await expect(fn()).rejects.toThrow(/createReactNativeCache/);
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

    it("MediaCache.create() rejects", async () => {
      await expect(webEntry.MediaCache.create()).rejects.toThrow(
        /not available on web/,
      );
    });

    it("serializeConfig() throws", () => {
      expect(() => webEntry.serializeConfig()).toThrow(/not available on web/);
    });
  });
});
