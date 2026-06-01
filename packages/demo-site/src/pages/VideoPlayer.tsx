import { useEffect, useMemo, useRef, useState } from "react";
import { createMediaCache, MemoryStorageAdapter } from "media-cache";
import { createMsePlayer } from "media-cache/video";
import type { ByteRange } from "media-cache";
import type { MsePlayer } from "media-cache/video";

/**
 * Minimal reference implementation of the public Video Streaming API from
 * the README — `createMediaCache()` + `createMsePlayer()`. Nothing else.
 *
 * If this page can't play, the library is broken; the existing Streaming
 * Range Cache page (which wires its own session manually) is hiding the
 * regression behind a lot of demo plumbing.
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
  const cache = useMemo(
    () =>
      createMediaCache({
        name: "video-player-demo",
        storage: new MemoryStorageAdapter(),
      }),
    [],
  );

  const containerRef = useRef<HTMLDivElement>(null);
  const playerRef = useRef<MsePlayer | null>(null);
  const [choice, setChoice] = useState<VideoChoice>(VIDEO_CHOICES[0]);
  const [stats, setStats] = useState<PlayerStats>(EMPTY_STATS);
  const [status, setStatus] = useState<string>("idle");
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setStats(EMPTY_STATS);
    setStatus("idle");
    setError(null);

    const player = createMsePlayer({
      url: choice.url,
      cache,
      mimeType: choice.mime,
    });

    const unsubs: Array<() => void> = [];

    unsubs.push(
      player.on("cacheProgress", (e) => {
        if (e.type !== "cacheProgress") return;
        setStats((s) => ({
          ...s,
          cachedBytes: e.cachedBytes,
          totalSize: e.totalSize,
          percent: e.percent,
          ranges: e.ranges,
        }));
      }),
    );

    unsubs.push(
      player.on("timeupdate", (e) => {
        if (e.type !== "timeupdate" && e.type !== "playing") return;
        setStats((s) => ({ ...s, currentTime: e.currentTime, duration: e.duration }));
      }),
    );

    unsubs.push(
      player.on("playing", () => setStatus("playing")),
    );
    unsubs.push(player.on("pause", () => setStatus("paused")));
    unsubs.push(player.on("ended", () => setStatus("ended")));
    unsubs.push(
      player.on("error", (e) => {
        if (e.type !== "error") return;
        setError(`[${e.phase ?? "unknown"}] ${e.error.message}`);
      }),
    );
    unsubs.push(player.on("complete", () => setStatus("fully cached")));

    if (containerRef.current) {
      containerRef.current.innerHTML = "";
      containerRef.current.appendChild(player.video);
    }
    player.video.controls = true;

    playerRef.current = player;
    setStatus("ready");

    return () => {
      for (const u of unsubs) u();
      player.destroy();
      playerRef.current = null;
    };
  }, [cache, choice]);

  useEffect(() => () => cache.destroy(), [cache]);

  return (
    <div>
      <div className="page-header">
        <h1>Video Player (Reference)</h1>
        <p>
          Minimal MSE player following the README — just{" "}
          <code>createMediaCache()</code> + <code>createMsePlayer()</code>.
          Cache lives in memory; the player handles MSE, transmuxing, feeding
          and seeking automatically.
        </p>
      </div>

      <div className="card">
        <h2>Player</h2>
        <div
          style={{
            display: "flex",
            gap: 8,
            flexWrap: "wrap",
            marginBottom: 12,
          }}
        >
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
        </div>
        <div
          ref={containerRef}
          style={{
            width: "100%",
            maxWidth: 854,
            background: "#000",
            borderRadius: "var(--radius)",
          }}
        />
        {error && (
          <div style={{ marginTop: 12, color: "var(--danger)", fontSize: 13 }}>
            {error}
          </div>
        )}
      </div>

      <div className="card">
        <h2>Stats</h2>
        <div className="metric-grid">
          <Metric label="Status" value={status} />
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
import { createMsePlayer } from "media-cache/video";

const cache = createMediaCache({ name: "video-demo" });

const player = createMsePlayer({
  url: ${JSON.stringify(choice.url)},
  cache,
  mimeType: ${JSON.stringify(choice.mime)},
});

document.body.appendChild(player.video);
await player.play();`}</pre>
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
