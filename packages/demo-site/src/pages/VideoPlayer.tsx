import { useCallback, useEffect, useRef, useState } from "react";
import { createMediaCache } from "media-cache";
import type { ByteRange, MediaCache, StreamHandle } from "media-cache";
import type { VideoSession } from "media-cache/video";
import { CacheBufferBar } from "media-cache/react";
import { mapBytesToTimeline } from "media-cache/video";
import { STORAGE_ADAPTERS, getAdapter } from "../storage-adapters.ts";

/**
 * Reference MSE path using the unified streaming verb — `createMediaCache()` +
 * `cache.stream(url, opts).attach(video)`. No Service Worker: `attach()` feeds
 * an MSE MediaSource into a plain `<video>` from the same cache. The SW page
 * uses the *same* `cache.stream()` call but binds `handle.src` instead.
 *
 * A storage-adapter dropdown swaps the backing store. We keep one cache
 * instance per adapter alive (lazy) and switch between them — switching never
 * wipes data; "Clear cache" clears only the selected adapter.
 */

interface VideoChoice {
  id: "mp4" | "webm";
  label: string;
  url: string;
  mime: string;
}

const VIDEO_CHOICES: VideoChoice[] = [
  {
    id: "mp4",
    label: "MP4 / H.264 (transmuxed to fMP4)",
    url: "/api/media/manta.mp4",
    mime: 'video/mp4; codecs="avc1.4D4028"',
  },
  {
    id: "webm",
    label: "WebM / VP9 (raw passthrough)",
    url: "/api/media/manta.webm",
    mime: 'video/webm; codecs="vp9"',
  },
];

// Explicit streaming policy for the demo.
const STREAM_OPTS = {
  downloadMode: "progressive" as const,
  prefetchSeconds: 3,
  fetchAheadSeconds: 10,
};

function fmtBytes(n: number): string {
  if (!n) return "—";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

interface PlayerStats {
  cachedBytes: number;
  totalSize: number;
  percent: number;
  ranges: ByteRange[];
  currentTime: number;
  duration: number;
}

const EMPTY_STATS: PlayerStats = {
  cachedBytes: 0,
  totalSize: 0,
  percent: 0,
  ranges: [],
  currentTime: 0,
  duration: 0,
};

export function VideoPlayerPage() {
  const videoRef = useRef<HTMLVideoElement>(null);
  const handleRef = useRef<StreamHandle | null>(null);
  // One cache per adapter id, created lazily and kept alive across switches.
  const cachesRef = useRef<Map<string, MediaCache>>(new Map());

  const [adapterId, setAdapterId] = useState<string>(STORAGE_ADAPTERS[0].id);
  const [choice, setChoice] = useState<VideoChoice>(VIDEO_CHOICES[0]);
  const [stats, setStats] = useState<PlayerStats>(EMPTY_STATS);
  const [status, setStatus] = useState<string>("idle");
  const [error, setError] = useState<string | null>(null);

  const getCache = useCallback((id: string): MediaCache => {
    let c = cachesRef.current.get(id);
    if (!c) {
      c = createMediaCache({ name: `mse-${id}`, storage: getAdapter(id).make("mse") });
      cachesRef.current.set(id, c);
    }
    return c;
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    setStats(EMPTY_STATS);
    setStatus("idle");
    setError(null);

    let cancelled = false;
    let vs: VideoSession | null = null;
    const unsubs: Array<() => void> = [];

    const cache = getCache(adapterId);
    // Same verb as the SW page — here we drive MSE via attach() (no SW).
    const handle = cache.stream(choice.url, { mimeType: choice.mime, ...STREAM_OPTS });
    handleRef.current = handle;

    unsubs.push(
      handle.on("cacheProgress", (e) =>
        setStats((s) => ({
          ...s,
          cachedBytes: e.cachedBytes,
          totalSize: e.totalSize,
          percent: e.percent,
          ranges: e.ranges,
        })),
      ),
    );
    unsubs.push(handle.on("complete", () => setStatus("fully cached")));
    unsubs.push(
      handle.on("error", (e) =>
        setError(`[${e.phase ?? "unknown"}] ${e.error.message}`),
      ),
    );

    const onTime = () =>
      setStats((s) => ({
        ...s,
        currentTime: video.currentTime,
        duration: Number.isFinite(video.duration) ? video.duration : s.duration,
      }));
    const onPlaying = () => setStatus("playing");
    const onPause = () => setStatus("paused");
    const onEnded = () => setStatus("ended");
    video.addEventListener("timeupdate", onTime);
    video.addEventListener("durationchange", onTime);
    video.addEventListener("playing", onPlaying);
    video.addEventListener("pause", onPause);
    video.addEventListener("ended", onEnded);
    video.controls = true;

    setStatus("loading");
    handle
      .attach(video)
      .then((session) => {
        if (cancelled) {
          session?.destroy();
          return;
        }
        vs = session;
        setStatus(session ? "ready" : "native");
      })
      .catch((err) => {
        if (!cancelled) setError(String(err?.message ?? err));
      });

    return () => {
      cancelled = true;
      for (const u of unsubs) u();
      video.removeEventListener("timeupdate", onTime);
      video.removeEventListener("durationchange", onTime);
      video.removeEventListener("playing", onPlaying);
      video.removeEventListener("pause", onPause);
      video.removeEventListener("ended", onEnded);
      vs?.destroy();
      handle.cancel();
      handleRef.current = null;
      video.removeAttribute("src");
      video.load();
    };
  }, [adapterId, choice, getCache]);

  // Destroy every cache instance on unmount (does NOT delete persisted data).
  useEffect(() => {
    const caches = cachesRef.current;
    return () => {
      for (const c of caches.values()) c.destroy();
      caches.clear();
    };
  }, []);

  const clearCache = useCallback(async () => {
    try {
      await getCache(adapterId).clear();
      setStats(EMPTY_STATS);
    } catch (e) {
      setError(String((e as Error)?.message ?? e));
    }
  }, [adapterId, getCache]);

  return (
    <div>
      <div className="page-header">
        <h1>Video Player — MSE (no SW)</h1>
        <p>
          The unified streaming verb on the MSE path —{" "}
          <code>cache.stream(url, opts)</code> then{" "}
          <code>handle.attach(video)</code>, with{" "}
          <code>downloadMode: "progressive"</code>,{" "}
          <code>prefetchSeconds: 3</code>, <code>fetchAheadSeconds: 10</code>.
          Pick a storage adapter to swap the backing store.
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
              {STORAGE_ADAPTERS.map((a) => (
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
        <h2>Buffer</h2>
        <CacheBufferBar
          timeline={mapBytesToTimeline(
            stats.ranges,
            stats.totalSize,
            stats.duration * 1000,
          )}
          durationMs={stats.duration * 1000}
          currentTimeMs={stats.currentTime * 1000}
          height={14}
        />
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            fontSize: 12,
            color: "var(--text-secondary)",
            marginTop: 4,
          }}
        >
          <span>0</span>
          <span>{stats.totalSize ? fmtBytes(stats.totalSize) : "—"}</span>
        </div>
      </div>

      <div className="card">
        <h2>Stats</h2>
        <div className="metric-grid">
          <Metric label="Status" value={status} />
          <Metric label="Storage" value={getAdapter(adapterId).label} />
          <Metric
            label="Time"
            value={
              stats.duration
                ? `${stats.currentTime.toFixed(1)}s / ${stats.duration.toFixed(1)}s`
                : "—"
            }
          />
          <Metric
            label="Cached"
            value={`${fmtBytes(stats.cachedBytes)}${
              stats.totalSize ? ` / ${fmtBytes(stats.totalSize)}` : ""
            }`}
          />
          <Metric label="Cached %" value={`${stats.percent.toFixed(1)}%`} />
          <Metric label="Ranges" value={String(stats.ranges.length)} />
        </div>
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
        >{`import { createMediaCache } from "media-cache";
import { OPFSStorageAdapter } from "media-cache/web";

const cache = createMediaCache({ storage: new OPFSStorageAdapter(...) });

const handle = cache.stream(${JSON.stringify(choice.url)}, {
  mimeType: ${JSON.stringify(choice.mime)},
  downloadMode: "progressive",
  prefetchSeconds: 3,
  fetchAheadSeconds: 10,
});

await handle.attach(videoEl);   // feeds MSE from the cache
await handle.play();`}</pre>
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
