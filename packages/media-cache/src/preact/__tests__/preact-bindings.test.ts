import { describe, it, expect, vi, beforeEach } from "vitest";
import { createTestCache, createMockNetwork } from "../../testing.js";
import { createCacheStore } from "../../state-store.js";
import {
  useCachedMedia,
  useCacheState,
  useCacheDownload,
} from "../index.js";

describe("Preact bindings", () => {
  let cache: ReturnType<typeof createTestCache>;
  let network: ReturnType<typeof createMockNetwork>;

  beforeEach(() => {
    network = createMockNetwork();
    cache = createTestCache({ request: network.fetch });
    network.onGet("https://cdn.example.com/photo.jpg")
      .respond({ body: "photo-data", headers: { "Content-Type": "image/jpeg", "Content-Length": "10" } });
  });

  describe("useCachedMedia (no hooks — passthrough mode)", () => {
    it("returns passthrough when no hooks are provided", () => {
      const result = useCachedMedia(cache, "https://cdn.example.com/photo.jpg");
      expect(result.status).toBe("passthrough");
      expect(result.uri).toBe("https://cdn.example.com/photo.jpg");
      expect(result.loading).toBe(false);
    });

    it("returns null uri for null url in passthrough", () => {
      const result = useCachedMedia(cache, null);
      expect(result.status).toBe("passthrough");
      expect(result.uri).toBeNull();
    });
  });

  describe("useCacheState (no hooks — snapshot mode)", () => {
    it("returns current snapshot without hooks", () => {
      const store = createCacheStore(cache);
      const snap = useCacheState(store);
      expect(snap.metrics).toBeDefined();
      expect(snap.downloads).toBeDefined();
      store.destroy();
    });
  });

  describe("useCacheDownload (no hooks — snapshot mode)", () => {
    it("returns null for unknown download key", () => {
      const store = createCacheStore(cache);
      const dl = useCacheDownload(store, "nonexistent");
      expect(dl).toBeNull();
      store.destroy();
    });
  });

  describe("useCachedMedia (with mock hooks)", () => {
    function createMockHooks() {
      const effects: Array<() => void | (() => void)> = [];
      let stateSlot: any = null;
      let setterFn: any = null;
      const refs: any[] = [];

      return {
        hooks: {
          useState: <T>(init: T) => {
            if (stateSlot === null) {
              stateSlot = init;
              setterFn = (v: T | ((prev: T) => T)) => {
                stateSlot = typeof v === "function" ? (v as Function)(stateSlot) : v;
              };
            }
            return [stateSlot, setterFn] as const;
          },
          useEffect: (fn: () => void | (() => void), _deps?: unknown[]) => {
            effects.push(fn);
          },
          useRef: <T>(init: T) => {
            const r = { current: init };
            refs.push(r);
            return r;
          },
          useCallback: <T extends (...args: any[]) => any>(fn: T, _deps: unknown[]) => fn,
        } as any,
        runEffects: () => {
          const cleanups: Array<() => void> = [];
          for (const fn of effects) {
            const cleanup = fn();
            if (typeof cleanup === "function") cleanups.push(cleanup);
          }
          return cleanups;
        },
        getState: () => stateSlot,
      };
    }

    it("returns initial idle state (effects are deferred to Preact scheduler)", () => {
      const { hooks, runEffects } = createMockHooks();
      const result = useCachedMedia(cache, "https://cdn.example.com/photo.jpg", undefined, hooks);
      expect(result.status).toBe("idle");
      expect(result.loading).toBe(false);

      const cleanups = runEffects();
      expect(cleanups.length).toBeGreaterThan(0);
      cleanups.forEach((c) => c());
    });
  });
});
