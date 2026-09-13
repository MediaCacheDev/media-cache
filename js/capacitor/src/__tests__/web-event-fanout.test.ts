/**
 * Every `on()` re-broadcasts onto ONE Capacitor channel, so subscriptions to a
 * type have to share a single core subscription. Otherwise subscribing twice
 * does not give two streams — it gives every consumer of the channel two copies
 * of each event, and the counts any listener sees scale with how many other
 * listeners happen to exist.
 *
 * The iOS and Android plugins refcount per `(cacheId, eventType)` for exactly
 * this reason; these tests pin the web shim to the same contract.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { MediaCacheWeb } from "../web";
import { MemoryStorageAdapter } from "media-cache";
import type { CacheConfig } from "../definitions";

vi.mock("@capacitor/core", () => ({
  WebPlugin: class WebPlugin {
    notifyListeners(_name: string, _data: any) {}
  },
}));

const BODY = new TextEncoder().encode("fanout-payload");
const URL_A = "https://cdn.test/fanout-a.bin";

function makeConfig(storage: MemoryStorageAdapter): CacheConfig {
  return { name: "fanout-cache", maxSizeBytes: 50_000, web: { storage } };
}

describe("MediaCacheWeb — event fan-out", () => {
  let plugin: MediaCacheWeb;
  let cacheId: string;
  let broadcasts: { type: string; key: string }[];

  beforeEach(async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(BODY, { status: 200 })),
    );

    plugin = new MediaCacheWeb();
    broadcasts = [];
    // The channel every subscription writes to.
    vi.spyOn(plugin, "notifyListeners").mockImplementation(
      (name: string, data: any) => {
        if (name === "MediaCacheEvent") {
          broadcasts.push({ type: data.type, key: data.key });
        }
      },
    );

    ({ cacheId } = await plugin.create({ config: makeConfig(new MemoryStorageAdapter()) }));
  });

  afterEach(async () => {
    await plugin.destroy({ cacheId }).catch(() => {});
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("delivers one broadcast per event no matter how many listeners a type has", async () => {
    const ids = [];
    for (let i = 0; i < 3; i++) {
      ids.push((await plugin.on({ cacheId, eventType: "downloadCompleted" as any })).listenerId);
    }

    await plugin.get({ cacheId, url: URL_A });

    const completed = broadcasts.filter((b) => b.type === "downloadCompleted");
    expect(completed).toHaveLength(1);
    // Distinct listenerIds even though they share one subscription — the caller
    // still gets a handle it can hand back independently.
    expect(new Set(ids).size).toBe(3);
  });

  it("keeps broadcasting until the last listener is removed", async () => {
    const a = (await plugin.on({ cacheId, eventType: "downloadCompleted" as any })).listenerId;
    const b = (await plugin.on({ cacheId, eventType: "downloadCompleted" as any })).listenerId;

    await plugin.removeCacheListener({ cacheId, listenerId: a });
    broadcasts = [];
    await plugin.get({ cacheId, url: `${URL_A}?x=1` });
    expect(broadcasts.filter((e) => e.type === "downloadCompleted")).toHaveLength(1);

    await plugin.removeCacheListener({ cacheId, listenerId: b });
    broadcasts = [];
    await plugin.get({ cacheId, url: `${URL_A}?x=2` });
    expect(broadcasts.filter((e) => e.type === "downloadCompleted")).toHaveLength(0);
  });

  it("counts references per event type, not per cache", async () => {
    await plugin.on({ cacheId, eventType: "downloadStarted" as any });
    const completed = (await plugin.on({ cacheId, eventType: "downloadCompleted" as any }))
      .listenerId;

    await plugin.removeCacheListener({ cacheId, listenerId: completed });
    broadcasts = [];
    await plugin.get({ cacheId, url: `${URL_A}?y=1` });

    // Dropping the only `downloadCompleted` reference must not silence the
    // unrelated `downloadStarted` subscription.
    expect(broadcasts.filter((e) => e.type === "downloadStarted")).toHaveLength(1);
    expect(broadcasts.filter((e) => e.type === "downloadCompleted")).toHaveLength(0);
  });

  it("removing an unknown listenerId is a no-op", async () => {
    await plugin.on({ cacheId, eventType: "downloadCompleted" as any });
    await plugin.removeCacheListener({ cacheId, listenerId: "listener_nope" });

    broadcasts = [];
    await plugin.get({ cacheId, url: `${URL_A}?z=1` });
    expect(broadcasts.filter((e) => e.type === "downloadCompleted")).toHaveLength(1);
  });
});

/**
 * What the broadcast carries, not how many there are.
 *
 * The web shim used to hand-copy five fields onto the channel, so the
 * negative-cache payload the iOS and Android plugins send — and that
 * `CacheEvent` declares on all three — never existed on web.
 */
describe("MediaCacheWeb — event payload", () => {
  const URL_MISSING = "https://cdn.test/missing.bin";
  let plugin: MediaCacheWeb;
  let cacheId: string;
  let payloads: Record<string, any>[];

  beforeEach(async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) =>
        String(url).includes("missing")
          ? new Response("nope", { status: 404 })
          : new Response(BODY, { status: 200 }),
      ),
    );

    plugin = new MediaCacheWeb();
    payloads = [];
    vi.spyOn(plugin, "notifyListeners").mockImplementation(
      (name: string, data: any) => {
        if (name === "MediaCacheEvent") payloads.push(data);
      },
    );

    ({ cacheId } = await plugin.create({
      config: {
        name: "payload-cache",
        maxSizeBytes: 50_000,
        web: { storage: new MemoryStorageAdapter() },
        negativeCache: { enabled: true },
      },
    }));
  });

  afterEach(async () => {
    await plugin.destroy({ cacheId }).catch(() => {});
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("broadcasts the negative-cache fields on the failure events", async () => {
    await plugin.on({ cacheId, eventType: "failureRemembered" as any });
    await plugin.on({ cacheId, eventType: "fetchSuppressed" as any });

    await plugin.get({ cacheId, url: URL_MISSING }).catch(() => {});
    await plugin.get({ cacheId, url: URL_MISSING }).catch(() => {});

    const remembered = payloads.find((p) => p.type === "failureRemembered");
    const suppressed = payloads.find((p) => p.type === "fetchSuppressed");
    for (const p of [remembered, suppressed]) {
      expect(p).toMatchObject({ httpStatus: 404, consecutiveFailures: 1 });
      expect(p!.suppressUntil).toBeGreaterThan(Date.now());
    }
  });

  it("omits them elsewhere rather than sending zeros", async () => {
    // A padded `httpStatus` reads as HTTP 0 and a padded `suppressUntil` as
    // the epoch, so the plugins send nothing when there is nothing to say.
    await plugin.on({ cacheId, eventType: "downloadCompleted" as any });

    await plugin.get({ cacheId, url: URL_A });

    const completed = payloads.find((p) => p.type === "downloadCompleted");
    expect(completed).toBeDefined();
    expect("httpStatus" in completed!).toBe(false);
    expect("consecutiveFailures" in completed!).toBe(false);
    expect("suppressUntil" in completed!).toBe(false);
  });
});
