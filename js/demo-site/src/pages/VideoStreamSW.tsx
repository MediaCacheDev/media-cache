import { useCallback, useEffect, useRef, useState } from "react";
import { createMediaCache } from "media-cache";
import {
  registerMediaCacheSW,
  isServiceWorkerControlling,
} from "media-cache/sw-register";
import type { ByteRange, MediaCache, StreamHandle } from "media-cache";
import { CacheBufferBar } from "media-cache/react";
import { mapBytesToTimeline } from "media-cache/video";
import { SW_ADAPTERS, getAdapter, resolveVideoKey } from "../storage-adapters.ts";

/**
 * SW pull path — plain `<video src>` served by a Service Worker from a
 * worker-side RangeStore. No MSE. The page calls `cache.stream()` to register a
 * manifest + warm the head, then points a bare `<video>` at the URL (tagged
 * with `?__mc={adapter}` so the SW serves from the matching backing store).
 *
 * Memory is excluded here — the page and SW have separate memory, so only
 * persistent adapters (OPFS / IndexedDB / Cache API) are shareable.
 */

interface VideoChoice {
  id: "mp4" | "webm";
  label: string;
  url: string;
}

const VIDEO_CHOICES: VideoChoice[] = [
  { id: "mp4", label: "MP4 / H.264", url: "/api/media/manta.mp4" },
  { id: "webm", label: "WebM / VP9", url: "/api/media/manta.webm" },
];

const STREAM_OPTS = {
  downloadMode: "progressive" as const,
  prefetchSeconds: 3,
  fetchAheadSeconds: 10,
};

// Dev registers the module SW from source (Vite transforms on the fly); a
// production build emits a root-scoped /media-cache-sw.js.
const SW_URL = import.meta.env.DEV
  ? "/src/media-cache-sw.ts"
  : "/media-cache-sw.js";

type SwStatus = "registering" | "controlling" | "unsupported" | "error";

function fmtBytes(n: number): string {
  if (!n) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function VideoStreamSWPage() {
  const [swStatus, setSwStatus] = useState<SwStatus>("registering");
  const [adapterId, setAdapterId] = useState<string>(SW_ADAPTERS[0].id);
  const [choice, setChoice] = useState<VideoChoice>(VIDEO_CHOICES[0]);
  const [ranges, setRanges] = useState<ByteRange[]>([]);
  const [totalSize, setTotalSize] = useState(0);
  const [durationMs, setDurationMs] = useState(0);
  const [currentMs, setCurrentMs] = useState(0);
  const [log, setLog] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);

  // One page-side cache per adapter id, created lazily after the SW controls
  // the page (so its fetcher tags warm fetches with X-MediaCache-Bypass).
  const cachesRef = useRef<Map<string, MediaCache>>(new Map());
  const handleRef = useRef<StreamHandle | null>(null);
  const videoRef = useRef<HTMLVideoElement>(null);

  const addLog = useCallback((msg: string) => {
    const ts = new Date().toLocaleTimeString();
    setLog((l) => [`[${ts}] ${msg}`, ...l].slice(0, 60));
  }, []);

  const getCache = useCallback((id: string): MediaCache => {
    let c = cachesRef.current.get(id);
    if (!c) {
      c = createMediaCache({
        name: `sw-${id}`,
        storage: getAdapter(id).make("sw"),
        maxSizeBytes: 200 * 1024 * 1024,
      });
      cachesRef.current.set(id, c);
    }
    return c;
  }, []);

  // ── Register the Service Worker once ──
  useEffect(() => {
    let cancelled = false;
    if (!("serviceWorker" in navigator)) {
      setSwStatus("unsupported");
      return;
    }
    registerMediaCacheSW(SW_URL, { scope: "/", type: "module" })
      .then(() => {
        if (cancelled) return;
        setSwStatus(isServiceWorkerControlling() ? "controlling" : "registering");
        addLog("Service Worker registered and controlling the page.");
      })
      .catch((err) => {
        if (cancelled) return;
        setSwStatus("error");
        setError(String(err?.message ?? err));
      });
    return () => {
      cancelled = true;
    };
  }, [addLog]);

  // Destroy page caches on unmount (does NOT delete persisted data).
  useEffect(() => {
    const caches = cachesRef.current;
    return () => {
      for (const c of caches.values()) c.destroy();
      caches.clear();
    };
  }, []);

  // ── Stream the selected video once the SW controls the page ──
  useEffect(() => {
    if (swStatus !== "controlling") return;

    let cancelled = false;
    setRanges([]);
    setTotalSize(0);
    setDurationMs(0);
    setCurrentMs(0);
    setError(null);

    const cache = getCache(adapterId);
    const handle = cache.stream(choice.url, {
      cacheKey: resolveVideoKey(choice.url),
      ...STREAM_OPTS,
    });
    handleRef.current = handle;
    addLog(`cache.stream("${choice.url}") via ${getAdapter(adapterId).label} — warming head…`);

    // Push-driven cache progress (cached bytes / percent / byte ranges) — no
    // polling. Same `cacheProgress` event that drives the shared <CacheBufferBar>.
    let lastEnd = -1;
    const offProgress = handle.on("cacheProgress", (e) => {
      if (cancelled) return;
      setRanges(e.ranges);
      if (e.totalSize) setTotalSize(e.totalSize);
      const end = e.ranges.length ? Math.max(...e.ranges.map((r) => r.end)) : -1;
      if (end > lastEnd) {
        lastEnd = end;
        addLog(`cached ${fmtBytes(e.cachedBytes)} across ${e.ranges.length} range(s)`);
      }
    });

    // Track the <video> timeline so the time-based bar can position ranges + playhead.
    const video = videoRef.current;
    const onMeta = () => {
      if (video && Number.isFinite(video.duration)) setDurationMs(video.duration * 1000);
    };
    const onTime = () => video && setCurrentMs(video.currentTime * 1000);
    video?.addEventListener("loadedmetadata", onMeta);
    video?.addEventListener("durationchange", onMeta);
    video?.addEventListener("timeupdate", onTime);

    // `ready` resolves after the cheap probe (manifest registered, size known)
    // — NOT the full prefetch. That's all the SW needs to serve-and-fill from
    // byte 0; the prefetch keeps filling ahead in the background.
    handle.ready
      .catch(() => {
        /* probe failures still allow SW serve-and-fill from network */
      })
      .finally(() => {
        if (cancelled || !videoRef.current) return;
        // Plain <video src>, tagged so the SW serves from this adapter.
        videoRef.current.src = `${choice.url}?__mc=${adapterId}`;
        addLog(`Registered (probed) — <video src> attached (SW serves Range from ${getAdapter(adapterId).label}).`);
      });
    handle.prefetched
      .then(() => !cancelled && addLog("Prefetch window filled (background)."))
      .catch(() => {});

    return () => {
      cancelled = true;
      offProgress();
      video?.removeEventListener("loadedmetadata", onMeta);
      video?.removeEventListener("durationchange", onMeta);
      video?.removeEventListener("timeupdate", onTime);
      handle.cancel();
      handleRef.current = null;
      if (videoRef.current) videoRef.current.removeAttribute("src");
    };
  }, [swStatus, adapterId, choice, getCache, addLog]);

  const clearCache = useCallback(async () => {
    try {
      await getCache(adapterId).clear();
      setRanges([]);
      setTotalSize(0);
      setDurationMs(0);
      setCurrentMs(0);
      addLog(`Cleared ${getAdapter(adapterId).label} cache.`);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }, [adapterId, getCache, addLog]);

  const cachedBytes = ranges.reduce((a, r) => a + (r.end - r.start), 0);
  const percent = totalSize ? (cachedBytes / totalSize) * 100 : 0;

  return (
    <div>
      <div className="page-header">
        <h1>Video Streaming — Service Worker (Pull)</h1>
        <p>
          A plain <code>&lt;video src&gt;</code> served by a Service Worker from
          a worker-side RangeStore — no MSE. The page calls{" "}
          <code>cache.stream()</code> (<code>progressive</code>, 3s prefetch, 10s
          window) to register a manifest and warm the head; the SW then serves
          the browser's <code>Range</code> requests from cache, filling misses
          from the network. Pick a persistent storage adapter to route through.
        </p>
      </div>

      <div className="card">
        <h2>Player</h2>
        <div style={{ display: "flex", gap: 12, flexWrap: "wrap", alignItems: "center", marginBottom: 12 }}>
          <label style={{ display: "flex", gap: 6, alignItems: "center", fontSize: 13 }}>
            Storage:
            <select
              value={adapterId}
              onChange={(e) => setAdapterId(e.target.value)}
              style={{ padding: "4px 8px", borderRadius: "var(--radius)" }}
            >
              {SW_ADAPTERS.map((a) => (
                <option key={a.id} value={a.id}>{a.label}</option>
              ))}
            </select>
          </label>
          {VIDEO_CHOICES.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`btn ${choice.id === c.id ? "btn-primary" : "btn-secondary"}`}
              onClick={() => setChoice(c)}
              disabled={choice.id === c.id}
            >
              {c.label}
            </button>
          ))}
          <button type="button" className="btn btn-secondary" onClick={clearCache}>
            Clear cache ({getAdapter(adapterId).label})
          </button>
        </div>

        <video
          ref={videoRef}
          controls
          muted
          playsInline
          style={{
            width: "100%",
            maxWidth: 854,
            background: "#000",
            borderRadius: "var(--radius)",
            display: "block",
          }}
        />

        {error && (
          <div style={{ marginTop: 12, color: "var(--danger)", fontSize: 13 }}>
            {error}
          </div>
        )}
      </div>

      <div className="card">
        <h2>Cache state</h2>
        <div className="metric-grid">
          <Metric
            label="Service Worker"
            value={
              swStatus === "controlling"
                ? "controlling ✓"
                : swStatus === "registering"
                  ? "registering…"
                  : swStatus
            }
          />
          <Metric label="Storage" value={getAdapter(adapterId).label} />
          <Metric label="Cached" value={`${fmtBytes(cachedBytes)}${totalSize ? ` / ${fmtBytes(totalSize)}` : ""}`} />
          <Metric label="Cached %" value={`${percent.toFixed(1)}%`} />
          <Metric label="Ranges" value={String(ranges.length)} />
        </div>

        {/* Buffer bar — shared <CacheBufferBar> from media-cache/react, fed by
            the cacheProgress event mapped to the video timeline. */}
        <div style={{ marginTop: 12 }}>
          <CacheBufferBar
            timeline={mapBytesToTimeline(ranges, totalSize, durationMs)}
            durationMs={durationMs}
            currentTimeMs={currentMs}
            height={14}
            trackColor="var(--bg)"
            bufferedColor="var(--accent, #4f46e5)"
          />
        </div>
      </div>

      <div className="card">
        <h2>Range / fill log</h2>
        <pre
          style={{
            margin: 0,
            padding: 12,
            fontSize: 12,
            maxHeight: 220,
            overflowY: "auto",
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius)",
          }}
        >
          {log.length ? log.join("\n") : "No activity yet."}
        </pre>
        <p style={{ fontSize: 12, color: "var(--muted, #888)", marginTop: 8 }}>
          Tip: open DevTools → Network and reload — cached ranges are served by
          the Service Worker (look for the “(ServiceWorker)” size column), and a
          warm reload makes <strong>zero</strong> requests to the origin.
        </p>
      </div>

      <div className="card">
        <h2>Code</h2>
        <pre
          style={{
            margin: 0,
            padding: 12,
            fontSize: 12,
            background: "var(--bg)",
            border: "1px solid var(--border)",
            borderRadius: "var(--radius)",
            overflowX: "auto",
          }}
        >{`// service worker (one instance per adapter)
createMediaCacheSWHandler({
  cacheName: "demo-sw-default",
  instances: {
    opfs: { cacheName: "demo-sw-opfs", rangeStorage: {
      adapter: () => new OPFSStorageAdapter({ directoryName: "demo-sw-opfs" }),
      urlPatterns: [/\\/api\\/media\\//],
      resolveKey: (url) => new URL(url).pathname,
    } },
    // …idb, cacheapi
  },
});

// page
const cache = createMediaCache({ storage: ${JSON.stringify(getAdapter(adapterId).label)} adapter });
const handle = cache.stream(${JSON.stringify(choice.url)}, {
  downloadMode: "progressive", prefetchSeconds: 3, fetchAheadSeconds: 10,
});
await handle.ready;                       // probe only, NOT the prefetch
video.src = "${choice.url}?__mc=${adapterId}";  // SW serves from this adapter`}</pre>
      </div>
    </div>
  );
}

function Metric({ label, value }: { label: string; value: string }) {
  return (
    <div className="metric-card">
      <div className="metric-label">{label}</div>
      <div className="metric-value">{value}</div>
    </div>
  );
}
