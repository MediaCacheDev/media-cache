/**
 * A streamed video must be visible to the same instruments as everything else:
 * `cache.on(...)` and `getMetrics()`.
 *
 * It was not. `cache.stream()` handed the session a `new CacheEventEmitter()`
 * that nobody subscribed to, so a whole video played, cached and replayed
 * without raising one cache event or moving one counter.
 *
 * The accounting these tests pin down:
 *   • one session = one `mediaRequested` and one `cacheHit` *or* `cacheMiss`,
 *     so `hitRate` still means "of N media items, how many came from cache"
 *     and a video cannot swamp it with fifty range "requests";
 *   • one *logical fetch* = one `downloadStarted`/`downloadCompleted` pair —
 *     the probe, a moov fetch, or a whole window fill however many gaps it
 *     spans — matching what the C++ core reports for the same playback;
 *   • partial coverage is a miss that still credits the cached bytes.
 */

import { describe, it, expect, vi } from "vitest";
import { createMediaCache } from "../../media-cache.js";
import { MemoryStorageAdapter } from "../../storage/memory-storage.js";
import type { CacheEvent, CacheEventType, MediaCache } from "../../types.js";

const TEST_URL = "https://cdn.example.com/reel.mp4";
const FILE_SIZE = 256 * 1024;

function makeData(size: number): ArrayBuffer {
  const buf = new ArrayBuffer(size);
  const view = new Uint8Array(buf);
  for (let i = 0; i < size; i++) view[i] = i & 0xff;
  return buf;
}

function rangeFetcher(data: ArrayBuffer) {
  return vi.fn(async (_url: string, init?: RequestInit) => {
    if ((init?.method ?? "GET").toUpperCase() === "HEAD") {
      return new Response(null, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    const h = (init?.headers as Record<string, string> | undefined) ?? {};
    const m = h["Range"]?.match(/bytes=(\d+)-(\d*)/);
    if (!m) {
      return new Response(new Uint8Array(data) as unknown as BodyInit, {
        status: 200,
        headers: {
          "Content-Length": String(data.byteLength),
          "Accept-Ranges": "bytes",
        },
      });
    }
    const start = parseInt(m[1], 10);
    const end = m[2] ? parseInt(m[2], 10) + 1 : data.byteLength;
    const slice = data.slice(start, end);
    return new Response(new Uint8Array(slice) as unknown as BodyInit, {
      status: 206,
      headers: {
        "Content-Range": `bytes ${start}-${end - 1}/${data.byteLength}`,
        "Content-Length": String(slice.byteLength),
        "Accept-Ranges": "bytes",
      },
    });
  });
}

/** Record every cache event, in order. */
function record(cache: MediaCache) {
  const seen: CacheEvent[] = [];
  const types: CacheEventType[] = [
    "mediaRequested",
    "downloadStarted",
    "downloadCompleted",
    "downloadFailed",
    "downloadCancelled",
    "cacheHit",
    "cacheMiss",
  ];
  const offs = types.map((t) => cache.on(t, (e) => seen.push(e)));
  return {
    seen,
    of: (type: CacheEventType) => seen.filter((e) => e.type === type),
    stop: () => offs.forEach((off) => off()),
  };
}

describe("streamed video is visible to cache events", () => {
  it("emits the request lifecycle on the cache bus, not into a void", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });
    const events = record(cache);

    const handle = cache.stream(TEST_URL, { prefetchBytes: 64 * 1024 });
    await handle.prefetched;

    expect(events.of("mediaRequested")).toHaveLength(1);
    expect(events.of("mediaRequested")[0].key).toBe(handle.key);
    // Cold key, so: a miss, and never both.
    expect(events.of("cacheMiss")).toHaveLength(1);
    expect(events.of("cacheHit")).toHaveLength(0);

    events.stop();
    await cache.destroy();
  });

  it("counts one request per session, not one per range", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });
    const events = record(cache);

    const handle = cache.stream(TEST_URL, { prefetchBytes: 64 * 1024 });
    await handle.prefetched;
    // Force several more ranges, each of which is its own download.
    await handle.session.requestRange(64 * 1024, 160 * 1024);

    const started = events.of("downloadStarted");
    const completed = events.of("downloadCompleted");
    expect(started.length).toBeGreaterThan(1);
    expect(completed).toHaveLength(started.length);
    // …and yet still exactly one request against the hit rate.
    expect(cache.getMetrics().totalRequests).toBe(1);

    events.stop();
    await cache.destroy();
  });

  it("counts the bytes it actually pulled", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 64 * 1024 });
    await handle.prefetched;
    await handle.session.requestRange(0, FILE_SIZE - 1);

    const buffered = (await handle.session.getBufferedRanges()).reduce(
      (sum, r) => sum + (r.toBytes - r.fromBytes),
      0,
    );
    const metrics = cache.getMetrics();
    // Every byte on disk came over the wire in this session, so the counter
    // should agree exactly. It read 0 before the fix, whatever was downloaded.
    expect(buffered).toBeGreaterThan(FILE_SIZE / 2);
    expect(metrics.totalBytesDownloaded).toBe(buffered);
    expect(metrics.cacheMisses).toBe(1);

    await cache.destroy();
  });

  it("a fully cached replay is a hit, and costs no requests", async () => {
    const storage = new MemoryStorageAdapter();
    const fetcher = rangeFetcher(makeData(FILE_SIZE));
    const cache = createMediaCache({ storage, request: fetcher as never });

    const first = cache.stream(TEST_URL);
    await first.ready;
    await first.session.requestRange(0, FILE_SIZE);
    first.cancel();

    const callsAfterWarm = fetcher.mock.calls.length;
    const events = record(cache);

    const replay = cache.stream(TEST_URL);
    await replay.ready;

    expect(events.of("cacheHit")).toHaveLength(1);
    expect(events.of("cacheMiss")).toHaveLength(0);
    expect(events.of("cacheHit")[0]).toMatchObject({ size: FILE_SIZE });
    // The point of the whole library: the replay reached the network not at all.
    expect(fetcher.mock.calls.length).toBe(callsAfterWarm);
    expect(cache.getMetrics().totalBytesServedFromCache).toBe(FILE_SIZE);

    events.stop();
    await cache.destroy();
  });

  it("a partly cached session is a miss that still credits the cached bytes", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });

    const first = cache.stream(TEST_URL, { prefetchBytes: 64 * 1024 });
    await first.prefetched;
    const cachedSoFar = (await first.session.getBufferedRanges()).reduce(
      (sum, r) => sum + (r.toBytes - r.fromBytes),
      0,
    );
    first.cancel();
    expect(cachedSoFar).toBeGreaterThan(0);
    expect(cachedSoFar).toBeLessThan(FILE_SIZE);

    const events = record(cache);
    const second = cache.stream(TEST_URL);
    await second.ready;

    // Still needed the network, so: a miss.
    expect(events.of("cacheMiss")).toHaveLength(1);
    expect(events.of("cacheHit")).toHaveLength(0);
    // But those bytes really were saved, and bandwidthSaved should say so.
    expect(events.of("cacheMiss")[0]).toMatchObject({ bytesFromCache: cachedSoFar });

    events.stop();
    await cache.destroy();
  });

  it("lists a streamed video at the size it actually occupies", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });

    const handle = cache.stream(TEST_URL);
    await handle.ready;
    await handle.session.requestRange(0, FILE_SIZE);

    const listed = (await cache.list()).find((e) => e.key === handle.key);
    // Bytes live in the packed chunk table, not on the row — reporting the row
    // raw listed a fully cached video as 0 B.
    expect(listed).toBeDefined();
    expect(listed!.size).toBe(FILE_SIZE);
    expect(listed!.complete).toBe(true);

    await cache.destroy();
  });

  /**
   * Progress stays off the bus, and off it *for free*.
   *
   * The bus carries the coarse per-item lifecycle; per-write progress belongs
   * to the handle, which is where the cadence gate lives. Routing it to the bus
   * as well looked harmless and was not: the gate is fed by handle
   * subscriptions, so a bus-only subscriber resolved to "emit on every write"
   * and paid a full buffered-range walk per range — while a handle subscriber
   * asking for 1 Hz paid none. Hybrid bridges are where that hurts.
   *
   * So this asserts the expensive work never happens, not merely that no event
   * arrives: an ungated emit that nobody hears still costs the walk.
   */
  it("keeps streamed progress off the cache bus, and does no work for it", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });

    let busProgress = 0;
    // Not in `CacheEventType`, so a TS caller cannot write this at all. Cast to
    // pin the runtime half: a JS caller doing it must not switch on any work.
    const off = (cache.on as (t: string, fn: () => void) => () => void)(
      "cacheProgress",
      () => busProgress++,
    );

    const handle = cache.stream(TEST_URL, { prefetchBytes: 16 * 1024 });
    await handle.prefetched;

    const session = handle.session as unknown as {
      getBufferedRanges: () => Promise<unknown>;
    };
    const original = session.getBufferedRanges.bind(session);
    let walks = 0;
    session.getBufferedRanges = async () => {
      walks++;
      return original();
    };

    for (let i = 0; i < 16; i++) {
      await handle.session.requestRange(i * 4096, (i + 1) * 4096);
    }

    expect(busProgress).toBe(0);
    expect(walks).toBe(0);

    off();
    await cache.destroy();
  });

  it("still delivers progress to a handle subscriber, at the cadence it asked for", async () => {
    const storage = new MemoryStorageAdapter();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 16 * 1024 });
    let ticks = 0;
    handle.on("cacheProgress", () => ticks++, { everyMs: 1000 });
    await handle.prefetched;

    for (let i = 0; i < 16; i++) {
      await handle.session.requestRange(i * 4096, (i + 1) * 4096);
    }

    // 16 writes inside one 1 s window: coalesced, not one tick each.
    expect(ticks).toBeGreaterThan(0);
    expect(ticks).toBeLessThan(16);

    await cache.destroy();
  });

  /**
   * Every network fetch in the streaming path must go through a wrapper that
   * raises the download lifecycle — `fetchRangeTracked` for a one-shot fetch
   * (probe, moov), `fetchGapsAggregated` for a window fill.
   *
   * Behavioural coverage cannot reach all of them: `ensureMoov()` only fetches
   * for a moov-last file whose eager probe fetch was skipped or failed, which
   * needs a real MP4 box layout rather than the synthetic bytes here. It was
   * exactly that call site that was left untracked, so a non-faststart video —
   * the kind whose moov costs the most to fetch — under-reported its bytes.
   *
   * So assert the invariant on the source: the untracked `fetchRangeResolved`
   * is called only by wrappers, and every wrapper actually emits.
   */
  /**
   * How a window is fragmented is an artefact of what was cached before, not
   * something a consumer should have to see. The C++ core reports a whole fill
   * as one download (`downloadMissing` fans out internally and calls back
   * once); JS used to emit a pair per gap, so identical playback produced N
   * downloads on web and 1 on native.
   *
   * The fetcher call count is what makes this a real assertion: it proves the
   * window genuinely spanned several gaps, so a single pair is aggregation and
   * not a one-gap window trivially satisfying the count.
   */
  it("counts a fragmented window fill as one download, not one per gap", async () => {
    const storage = new MemoryStorageAdapter();
    const fetcher = rangeFetcher(makeData(FILE_SIZE));
    const cache = createMediaCache({ storage, request: fetcher as never });

    const handle = cache.stream(TEST_URL, { prefetchBytes: 4096 });
    await handle.prefetched;

    // Well past the probe window, which has already cached the head — inside
    // it there would be nothing missing and so nothing to aggregate.
    const BASE = 100_000;
    // Two disjoint stripes, so the window below has holes between them.
    await handle.session.requestRange(BASE, BASE + 4096);
    await handle.session.requestRange(BASE + 20_000, BASE + 24_096);

    const events = record(cache);
    const callsBefore = fetcher.mock.calls.length;
    await handle.session.requestRange(BASE, BASE + 30_000);
    const gapFetches = fetcher.mock.calls.length - callsBefore;

    expect(gapFetches).toBeGreaterThan(1);
    expect(events.of("downloadStarted")).toHaveLength(1);
    expect(events.of("downloadCompleted")).toHaveLength(1);

    // Bytes are summed across the gaps, so the regrouping is invisible to
    // `totalBytesDownloaded`.
    const completed = events.of("downloadCompleted")[0] as unknown as { size: number };
    expect(completed.size).toBeGreaterThan(4096);

    events.stop();
    await cache.destroy();
  });

  it("still terminates the download it announced when the fill is aborted", async () => {
    const storage = new MemoryStorageAdapter();
    const abort = new AbortController();
    const cache = createMediaCache({
      storage,
      request: rangeFetcher(makeData(FILE_SIZE)) as never,
    });

    const handle = cache.stream(TEST_URL, {
      prefetchBytes: 4096,
      signal: abort.signal,
    });
    await handle.prefetched;

    const events = record(cache);
    abort.abort();
    await handle.session.requestRange(8 * 4096, 12 * 4096);

    // One aggregate pair means the abort check sits *inside* the pair, so
    // without a terminal event the reactive store would show this key as
    // downloading for good.
    expect(events.of("downloadStarted")).toHaveLength(1);
    expect(events.seen.filter((e) => e.type === "downloadCancelled")).toHaveLength(1);

    events.stop();
    await cache.destroy();
  });

  it("routes every ranged fetch through a wrapper that emits", async () => {
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(
      new URL("../streaming-cache.ts", import.meta.url),
      "utf8",
    );

    const declaration = [...src.matchAll(/async function fetchRangeResolved\(/g)].length;
    expect(declaration).toBe(1);

    const WRAPPERS = ["fetchRangeTracked", "fetchGapsAggregated"] as const;
    // One call per wrapper, and nothing else. A new call site here is an
    // untracked fetch: wrap it, or add it with a reason its bytes don't count.
    const callSites = [...src.matchAll(/\bfetchRangeResolved\(/g)].length - declaration;
    expect(callSites).toBe(WRAPPERS.length);

    // …and a "wrapper" that doesn't emit would satisfy the count while
    // tracking nothing.
    for (const name of WRAPPERS) {
      const from = src.indexOf(`async function ${name}(`);
      expect(from).toBeGreaterThan(-1);
      const next = src.indexOf("\n  async function ", from + 1);
      const body = src.slice(from, next === -1 ? src.length : next);
      expect(body).toContain('type: "downloadStarted"');
    }
  });
});
