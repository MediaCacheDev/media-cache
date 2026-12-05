/**
 * The simulated origin the playground's cache talks to.
 *
 * Everything here runs in the tab. `new MediaCache({ request })` resolves one
 * fetcher and the whole stack - downloads, revalidation, MSE, fetch-ahead -
 * goes through it, so a function is a complete origin as far as the library is
 * concerned. Nothing reaches the network except the one-off load of the demo
 * video file.
 *
 * Three jobs, in order:
 *
 *   1. **Conditions.** Offline, latency, forced failures and throttling, which
 *      is what makes retry, stale-if-error and fetch-ahead visible.
 *   2. **Server-side state.** The reader can bump a JSON payload's version or
 *      change its Cache-Control. Both are applied by rewriting the request on
 *      the way out, never the URL the cache was given - a cache key that
 *      changed when you moved a slider would quietly invalidate the entry and
 *      every strategy demo would be a lie.
 *   3. **Routing.** Video and images are served from Blobs here; everything
 *      else is the shared `/cdn/*` origin the e2e suites run against.
 */

import type { Fetcher } from "media-cache";
// The origin the test suite uses, imported rather than reimplemented. Outside
// the site directory on purpose: one copy of these routes, three consumers.
import { createSyntheticOrigin } from "../../../../../test-server/origin/synthetic.js";
import { demoImage } from "./assets";

/** Absolute and obviously fake, so no log line looks like a real host. */
export const ORIGIN = "https://origin.mediacache.test";

export const url = (path: string) => `${ORIGIN}${path}`;

/** Paths this module serves itself, before the shared origin gets a look. */
const VIDEO_PATH = "/cdn/media/playground-video.mp4";
const IMAGE_PREFIX = "/cdn/img/";
const JSON_PREFIX = "/cdn/json/";
const BROKEN_PATH = "/cdn/broken/asset.json";

/**
 * The demo video's URL on the simulated origin. Exported rather than composed
 * at each site because it doubles as the cache key: the video stage streams it
 * and the Prefetch button warms it, and the two only meet in the cache if they
 * spell it identically.
 */
export const VIDEO_URL = url(VIDEO_PATH);

/**
 * An asset the reader can break on demand, for the negative-cache demo.
 *
 * Separate from the `failNext` / `offline` knobs, and it has to be: those
 * throw a `TypeError`, the way `fetch` does when it cannot reach a host, so
 * they produce a *transport* failure. The negative cache deliberately does not
 * remember those - a transport failure describes the reader's network, not the
 * asset - so demonstrating suppression needs an origin that answers, with a
 * status.
 */
export const BROKEN_URL = url(BROKEN_PATH);

export interface OriginKnobs {
  /** Every request fails, as if the network were gone. */
  offline: boolean;
  /** Delay before the response starts, in ms. */
  latencyMs: number;
  /** 0 means unthrottled; otherwise the body is paced to this rate. */
  throttleKbps: number;
  /** Fail this many upcoming requests, then recover. Drives the retry demo. */
  failNext: number;
  /** Sent as Cache-Control on image and synthetic responses - the entry's TTL. */
  cacheControl: string;
  /** Whether JSON and image responses carry an ETag, which is what enables 304s. */
  etag: boolean;
  /**
   * The status `BROKEN_URL` answers with. 200 means the asset has recovered,
   * which is how the demo shows a success clearing the remembered failure.
   */
  brokenStatus: number;
}

export const DEFAULT_KNOBS: OriginKnobs = {
  offline: false,
  latencyMs: 120,
  throttleKbps: 0,
  failNext: 0,
  cacheControl: "max-age=60",
  etag: true,
  brokenStatus: 404,
};

export interface LogEntry {
  id: number;
  /** ms since the origin was created, so the log reads as a timeline. */
  at: number;
  method: string;
  /** Path plus query, without the origin - the full URL is mostly noise. */
  path: string;
  range: string | null;
  /** 0 when the request never got a response (offline, forced failure). */
  status: number;
  bytes: number;
  ms: number;
  note?: string;
}

export interface PlaygroundOrigin {
  /** Pass this to `new MediaCache({ request })`. */
  fetcher: Fetcher;
  setKnobs(next: Partial<OriginKnobs>): void;
  getKnobs(): OriginKnobs;
  /** Serve the demo video from these bytes. Null unloads it. */
  setVideoBlob(blob: Blob | null): void;
  /**
   * Whether the demo video has been loaded. Lives here rather than in the
   * stage so that rebuilding the cache - which remounts the stage - does not
   * make the reader fetch the file again.
   */
  hasVideo(): boolean;
  /** Change the JSON payload the origin returns, without changing its URL. */
  bumpJsonVersion(): number;
  getJsonVersion(): number;
  clearLog(): void;
  getLog(): LogEntry[];
  subscribe(listener: () => void): () => void;
}

const MAX_LOG = 300;

export function createPlaygroundOrigin(): PlaygroundOrigin {
  const synthetic = createSyntheticOrigin();
  const started = Date.now();

  let knobs: OriginKnobs = { ...DEFAULT_KNOBS };
  let videoBlob: Blob | null = null;
  let jsonVersion = 1;
  let nextId = 1;
  let log: LogEntry[] = [];

  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((l) => l());

  /**
   * Whether the response carried a body at all - a HEAD never does, and the
   * no-content statuses do not either, however large their Content-Length
   * says the resource is.
   */
  const hasBody = (method: string, status: number) =>
    method !== "HEAD" && status !== 204 && status !== 304;

  function record(entry: Omit<LogEntry, "id" | "at">) {
    log = [
      ...log.slice(Math.max(0, log.length - (MAX_LOG - 1))),
      { ...entry, id: nextId++, at: Date.now() - started },
    ];
    notify();
  }

  const fetcher: Fetcher = async (requestUrl, init) => {
    const startedAt = performance.now();
    const method = init?.method ?? "GET";
    const headers = new Headers(init?.headers as HeadersInit | undefined);
    const range = headers.get("range");
    const parsed = new URL(requestUrl, ORIGIN);
    const shownPath = parsed.pathname + parsed.search;

    const fail = (note: string): never => {
      record({
        method,
        path: shownPath,
        range,
        status: 0,
        bytes: 0,
        ms: Math.round(performance.now() - startedAt),
        note,
      });
      // A TypeError is what `fetch` throws when it cannot reach a host, and
      // the retry and stale-if-error paths key off a thrown error rather than
      // a status, so this has to throw rather than return a 5xx.
      throw new TypeError(`Failed to fetch: ${note}`);
    };

    if (knobs.offline) fail("offline");
    if (knobs.failNext > 0) {
      knobs = { ...knobs, failNext: knobs.failNext - 1 };
      notify();
      fail("forced failure");
    }

    if (knobs.latencyMs > 0) await sleep(knobs.latencyMs);

    let response: Response;
    if (parsed.pathname === VIDEO_PATH) {
      response = serveBlob(videoBlob, range, "video/mp4");
    } else if (parsed.pathname.startsWith(IMAGE_PREFIX)) {
      const index = Number(parsed.pathname.slice(IMAGE_PREFIX.length)) || 0;
      // Each image is drawn once and memoised, so its bytes never change and
      // the index alone is a valid validator.
      const etag = knobs.etag ? `"img-${index}"` : null;
      const validators: Record<string, string> = {
        "Cache-Control": knobs.cacheControl,
        ...(etag ? { ETag: etag } : {}),
      };
      response =
        etag && headers.get("if-none-match") === etag
          ? new Response(null, { status: 304, headers: validators })
          : serveBlob(await demoImage(index), range, "image/jpeg", validators);
    } else if (parsed.pathname === BROKEN_PATH) {
      response = serveBroken(knobs.brokenStatus);
    } else {
      response = await serveSynthetic(parsed, method, headers);
    }

    const declared = Number(response.headers.get("content-length") ?? 0);
    if (knobs.throttleKbps > 0 && response.body) {
      response = new Response(throttle(response.body, knobs.throttleKbps), {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      });
    }

    record({
      method,
      path: shownPath,
      range,
      status: response.status,
      // Content-Length is what the equivalent GET would have returned, which
      // is not what crossed the wire: a HEAD carries none of it, and neither
      // does a 304. The HUD's headline is "over the wire", so a body-less
      // response has to count zero - three HEADs while warming the video
      // were reading as three times its size in traffic.
      bytes: hasBody(method, response.status) ? declared : 0,
      ms: Math.round(performance.now() - startedAt),
    });
    return response;
  };

  /**
   * Hand the request to the shared origin, with the reader's server-side state
   * folded in as query params it already understands. The cache never sees
   * these - it asked for `/cdn/json/config` and that is what it keys on.
   */
  async function serveSynthetic(
    parsed: URL,
    method: string,
    headers: Headers,
  ): Promise<Response> {
    const outgoing = new URL(parsed.toString());
    outgoing.searchParams.set("cc", knobs.cacheControl);

    if (parsed.pathname.startsWith(JSON_PREFIX)) {
      outgoing.searchParams.set("body", JSON.stringify(jsonPayload(jsonVersion)));
      if (knobs.etag) outgoing.searchParams.set("etag", `v${jsonVersion}`);
    }

    const response = await synthetic.handle(
      new Request(outgoing.toString(), { method, headers }),
    );
    return response ?? new Response("Not found", { status: 404 });
  }

  return {
    fetcher,
    setKnobs(next) {
      knobs = { ...knobs, ...next };
      notify();
    },
    getKnobs: () => knobs,
    setVideoBlob(blob) {
      videoBlob = blob;
      notify();
    },
    hasVideo: () => videoBlob !== null,
    bumpJsonVersion() {
      jsonVersion += 1;
      notify();
      return jsonVersion;
    },
    getJsonVersion: () => jsonVersion,
    clearLog() {
      log = [];
      notify();
    },
    getLog: () => log,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/**
 * The breakable asset.
 *
 * The error responses must carry no `Cache-Control` at all. `no-store` on an
 * *error* is the origin saying "do not remember this", and with
 * `honorServerHeaders` on by default the negative cache obeys it - nothing is
 * recorded, nothing is suppressed, and every repeat goes back to the origin.
 * It was here for a while and it silently turned the whole demo off.
 *
 * The 200 keeps it: that path is "the asset came back", and it has to be
 * re-fetched on each press for the recovery to be a recovery rather than a
 * cache hit. `no-store` on a success has no bearing on the failure record,
 * which any success clears.
 */
function serveBroken(status: number): Response {
  if (status === 200) {
    return new Response(JSON.stringify({ ok: true, recovered: true }), {
      status: 200,
      headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
    });
  }
  return new Response(JSON.stringify({ error: "broken", status }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The body behind /cdn/json/*, versioned by the Bump control. */
export function jsonPayload(version: number) {
  return {
    version,
    feature: "media-cache",
    updatedAt: new Date().toISOString(),
    items: Array.from({ length: 3 }, (_, i) => ({
      id: i + 1,
      title: `Item ${i + 1} (v${version})`,
    })),
  };
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * Range-aware serving from a Blob - the whole of `serveMedia` minus the
 * filesystem. `slice()` is a view, so this never copies the video.
 */
function serveBlob(
  blob: Blob | null,
  range: string | null,
  contentType: string,
  extraHeaders: Record<string, string> = {},
): Response {
  if (!blob) {
    return new Response("Not loaded", { status: 404 });
  }
  const total = blob.size;
  const match = range ? /^bytes=(\d*)-(\d*)$/.exec(range) : null;

  if (match) {
    let start = match[1] !== "" ? parseInt(match[1], 10) : 0;
    let end = match[2] !== "" ? parseInt(match[2], 10) : total - 1;
    start = Math.max(0, Math.min(start, total - 1));
    end = Math.max(start, Math.min(end, total - 1));
    const slice = blob.slice(start, end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        "Content-Type": contentType,
        "Content-Length": String(slice.size),
        "Content-Range": `bytes ${start}-${end}/${total}`,
        "Accept-Ranges": "bytes",
        ...extraHeaders,
      },
    });
  }

  return new Response(blob, {
    status: 200,
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(total),
      "Accept-Ranges": "bytes",
      ...extraHeaders,
    },
  });
}

/**
 * Pace a body to roughly `kbps`. Emulates the test server's
 * `?__throttle_kbps`, and turns fetch-ahead from a paragraph into something
 * you can watch: drag the slider down and the buffer bar fills behind the
 * playhead instead of instantly.
 */
function throttle(body: ReadableStream<Uint8Array>, kbps: number) {
  const bytesPerSecond = (kbps * 1024) / 8;
  const reader = body.getReader();

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) {
        controller.close();
        return;
      }
      // 16 KB at a time so the pacing is smooth rather than one long stall
      // followed by the whole body at once.
      const CHUNK = 16 * 1024;
      for (let offset = 0; offset < value.length; offset += CHUNK) {
        const piece = value.subarray(offset, offset + CHUNK);
        await sleep((piece.length / bytesPerSecond) * 1000);
        controller.enqueue(piece);
      }
    },
    cancel(reason) {
      void reader.cancel(reason);
    },
  });
}
