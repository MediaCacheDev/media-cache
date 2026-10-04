/**
 * Runs conformance/strategies.json, the strategy cases shared with the C++
 * core's test_strategy_conformance.cpp.
 */
import { readFileSync } from "node:fs";
import { describe, it, expect, vi } from "vitest";
import { MediaCache } from "../media-cache.js";
import { MemoryStorageAdapter } from "../storage/memory-storage.js";
import type { CacheStrategy } from "../types.js";

type Body = "cached" | "network" | "none";

interface ConformanceCase {
  name: string;
  strategy: CacheStrategy;
  entry: "none" | "fresh" | "expired" | "too-stale";
  network: "ok" | "offline" | "http-500";
  staleIfError?: false;
  expect: { served: "cached" | "network" | "error"; fetched: boolean; stored?: Body };
}

const conformance: { cases: ConformanceCase[] } = JSON.parse(
  readFileSync(new URL("../../../../conformance/strategies.json", import.meta.url), "utf8"),
);

const URL_A = "https://cdn.test/conformance.bin";
const STORAGE_KEY = "mediacache::" + URL_A;
const CACHED_BODY = "cached-body";
const NETWORK_BODY = "network-body-longer";
const NO_RETRY = { transport: { enabled: false }, http: { enabled: false } };

function bodyResponse(body: string, headers: Record<string, string> = {}): Response {
  const bytes = new TextEncoder().encode(body);
  return new Response(bytes, {
    status: 200,
    headers: { "Content-Length": String(bytes.byteLength), ...headers },
  });
}

/** Writes the cached body in the state the case names, through a cache that is then closed. */
async function seed(storage: MemoryStorageAdapter, entry: ConformanceCase["entry"]): Promise<void> {
  if (entry === "none") return;
  const headers: Record<string, string> =
    entry === "too-stale" ? { "Cache-Control": "max-age=0, stale-while-revalidate=0" } : {};
  const warm = new MediaCache({ storage, request: async () => bodyResponse(CACHED_BODY, headers) });
  await warm.get(URL_A, entry === "expired" ? { ttl: 0 } : undefined);
  warm.destroy();
  if (entry !== "fresh") await new Promise((r) => setTimeout(r, 10));
}

function networkFetcher(network: ConformanceCase["network"]) {
  return vi.fn(async () => {
    if (network === "offline") throw new TypeError("Failed to fetch (offline)");
    if (network === "http-500") return new Response("server error", { status: 500 });
    return bodyResponse(NETWORK_BODY);
  });
}

async function storedBody(storage: MemoryStorageAdapter): Promise<Body> {
  const data = await storage.read(STORAGE_KEY);
  if (!data) return "none";
  const text = new TextDecoder().decode(data);
  if (text === CACHED_BODY) return "cached";
  if (text === NETWORK_BODY) return "network";
  throw new Error(`unexpected stored body: ${text}`);
}

describe("strategy conformance (conformance/strategies.json)", () => {
  it.each(conformance.cases)("$name", async (c) => {
    const storage = new MemoryStorageAdapter();
    await seed(storage, c.entry);

    const fetcher = networkFetcher(c.network);
    const cache = new MediaCache({
      storage,
      request: fetcher,
      retry: NO_RETRY,
      ...(c.staleIfError === false ? { staleIfError: false } : {}),
    });
    try {
      let served: ConformanceCase["expect"]["served"];
      try {
        const result = await cache.get(URL_A, { strategy: c.strategy });
        const text = new TextDecoder().decode(await result.data());
        served = text === CACHED_BODY ? "cached" : text === NETWORK_BODY ? "network" : "error";
        expect(result.fromCache, "fromCache agrees with the body served").toBe(served === "cached");
      } catch {
        served = "error";
      }
      expect(served, "served").toBe(c.expect.served);

      // A background revalidation finishes after get() resolves; give one
      // that should not happen the chance to show up before checking.
      await new Promise((r) => setTimeout(r, 20));
      await vi.waitFor(async () => {
        expect(fetcher.mock.calls.length > 0, "fetched").toBe(c.expect.fetched);
        if (c.expect.stored) expect(await storedBody(storage), "stored").toBe(c.expect.stored);
      }, { timeout: 1000, interval: 20 });
    } finally {
      cache.destroy();
    }
  });
});
