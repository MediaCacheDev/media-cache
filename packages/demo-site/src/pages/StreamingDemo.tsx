import { useState, useCallback, useRef, useEffect } from "react";
import { MemoryStorageAdapter, createMediaCache } from "media-cache";
import type { MediaCache } from "media-cache";
import { createVideoSession } from "media-cache/video";
import type { VideoSession } from "media-cache/video";
import type { ByteRange, StreamHandle } from "media-cache";

interface DemoPlayer {
  handle: StreamHandle;
  video: HTMLVideoElement;
  /** MSE session backing the handle, captured from attach() (for stopCaching). */
  vs: VideoSession | null;
}

const VIDEO_URL = "/api/media/manta.mp4";
const MSE_MIME = 'video/mp4; codecs="avc1.4D4028"';
const CHUNK_SIZE = 131_072; // 128 KB per tick

// ─── Types ──────────────────────────────────────────────────

interface Stats {
  totalSize: number;
  cachedBytes: number;
  cachedPercent: number;
  networkRequests: number;
  cacheHits: number;
  ranges: ByteRange[];
}

const EMPTY_STATS: Stats = {
  totalSize: 0,
  cachedBytes: 0,
  cachedPercent: 0,
  networkRequests: 0,
  cacheHits: 0,
  ranges: [],
};

interface LogEntry {
  id: number;
  time: string;
  type: "fetch" | "cache-hit" | "seek" | "complete" | "abort" | "resume" | "play";
  detail: string;
}

// ─── Helpers ────────────────────────────────────────────────

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

function ts(): string {
  const d = new Date();
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${d.toLocaleTimeString("en-US", { hour12: false })}.${ms}`;
}

const MSE_SUPPORTED =
  typeof MediaSource !== "undefined" && MediaSource.isTypeSupported(MSE_MIME);

// ─── Page Component ─────────────────────────────────────────

export function StreamingDemoPage() {
  const [caching, setCaching] = useState(false);
  const [position, setPosition] = useState(0);
  const [stats, setStats] = useState<Stats>(EMPTY_STATS);
  const [log, setLog] = useState<LogEntry[]>([]);
  const [videoMode, setVideoMode] = useState<"none" | "cache" | "direct">("none");
  const [appendedUpTo, setAppendedUpTo] = useState(0);

  const containerRef = useRef<HTMLDivElement>(null);
  const vsRef = useRef<VideoSession | null>(null);
  const playerRef = useRef<DemoPlayer | null>(null);
  const networkCountRef = useRef(0);
  const cacheHitCountRef = useRef(0);
  const logIdRef = useRef(0);
  const cacheRef = useRef<MediaCache>(createMediaCache({
    name: "streaming-demo",
    storage: new MemoryStorageAdapter(),
  }));
  const cleanupFnsRef = useRef<(() => void)[]>([]);
  const playerCleanupRef = useRef<(() => void)[]>([]);

  // ─── Shared utilities ───────────────────────────────────

  const addLog = useCallback((type: LogEntry["type"], detail: string) => {
    setLog((prev) => [
      { id: ++logIdRef.current, time: ts(), type, detail },
      ...prev.slice(0, 199),
    ]);
  }, []);

  const refreshStatsFromSession = useCallback(async (session: VideoSession["session"]) => {
    const total = session.totalSize ?? 0;
    const ranges = await session.getBufferedRanges();
    const cachedBytes = ranges.reduce((s, r) => s + (r.end - r.start), 0);
    setStats({
      totalSize: total,
      cachedBytes,
      cachedPercent: total > 0 ? (cachedBytes / total) * 100 : 0,
      networkRequests: networkCountRef.current,
      cacheHits: cacheHitCountRef.current,
      ranges,
    });
  }, []);

  // ─── VideoSession lifecycle ─────────────────────────────

  const getOrCreateSession = useCallback((): VideoSession => {
    if (vsRef.current) return vsRef.current;

    const boundFetch = window.fetch.bind(window);
    const trackedFetcher = async (url: string, init?: RequestInit): Promise<Response> => {
      if (init?.method !== "HEAD") networkCountRef.current++;
      return boundFetch(url, init);
    };

    const vs = createVideoSession(VIDEO_URL, {
      cache: cacheRef.current,
      fetcher: trackedFetcher,
      mimeType: MSE_MIME,
      chunkSize: CHUNK_SIZE,
    });

    const cleanups: (() => void)[] = [];

    cleanups.push(vs.on("cacheProgress", (e) => {
      const maxEnd = e.ranges.length > 0
        ? Math.max(...e.ranges.map((r) => r.end))
        : 0;
      setPosition(maxEnd);
      setStats({
        totalSize: e.totalSize,
        cachedBytes: e.cachedBytes,
        cachedPercent: e.percent,
        networkRequests: networkCountRef.current,
        cacheHits: cacheHitCountRef.current,
        ranges: e.ranges,
      });
    }));

    cleanups.push(vs.on("feedProgress", (e) => {
      setAppendedUpTo(e.appendedUpTo);
    }));

    cleanups.push(vs.on("complete", (e) => {
      setCaching(false);
      addLog("complete", `Full video cached (${fmtBytes(e.totalSize)})`);
    }));

    cleanups.push(vs.on("error", (e) => {
      addLog("abort", `[${e.phase}] ${e.error.message}`);
      if (e.phase === "cache") setCaching(false);
    }));

    cleanups.push(vs.on("seekComplete", (e) => {
      addLog(
        "seek",
        `Seek → byte ${fmtBytes(e.byteOffset)} (${e.fromCache ? "cached" : "fetched"})`,
      );
    }));

    cleanupFnsRef.current = cleanups;
    vsRef.current = vs;
    return vs;
  }, [addLog]);

  useEffect(() => {
    return () => {
      cleanupFnsRef.current.forEach((fn) => fn());
      vsRef.current?.destroy();
      playerCleanupRef.current.forEach((fn) => fn());
      playerRef.current?.handle.cancel();
    };
  }, []);

  const destroyPlayer = useCallback(() => {
    playerCleanupRef.current.forEach((fn) => fn());
    playerCleanupRef.current = [];
    playerRef.current?.handle.cancel();
    playerRef.current = null;
    if (containerRef.current) containerRef.current.innerHTML = "";
  }, []);

  const destroyManualSession = useCallback(() => {
    cleanupFnsRef.current.forEach((fn) => fn());
    cleanupFnsRef.current = [];
    vsRef.current?.destroy();
    vsRef.current = null;
  }, []);

  const createAndMountPlayer = useCallback(async (): Promise<StreamHandle> => {
    destroyPlayer();
    destroyManualSession();

    const video = document.createElement("video");
    video.controls = true;
    video.style.width = "100%";
    video.style.height = "auto";
    video.style.display = "block";
    video.style.borderRadius = "var(--radius)";
    video.style.backgroundColor = "#000";
    video.setAttribute("playsinline", "");

    const handle = cacheRef.current.stream(VIDEO_URL, {
      mimeType: MSE_MIME,
      chunkSize: CHUNK_SIZE,
    });

    const cleanups: (() => void)[] = [];

    cleanups.push(handle.on("cacheProgress", (e) => {
      const maxEnd = e.ranges.length > 0
        ? Math.max(...e.ranges.map((r) => r.end))
        : 0;
      setPosition(maxEnd);
      setStats({
        totalSize: e.totalSize,
        cachedBytes: e.cachedBytes,
        cachedPercent: e.percent,
        networkRequests: networkCountRef.current,
        cacheHits: cacheHitCountRef.current,
        ranges: e.ranges,
      });
    }));

    cleanups.push(handle.on("complete", (e) => {
      setCaching(false);
      addLog("complete", `Full video cached (${fmtBytes(e.totalSize)})`);
    }));

    cleanups.push(handle.on("error", (e) => {
      addLog("abort", `[${e.phase ?? "unknown"}] ${e.error.message}`);
    }));

    cleanups.push(handle.on("seekComplete", (e) => {
      addLog("seek", `Seek → ${(e.timeMs / 1000).toFixed(1)}s`);
    }));

    playerCleanupRef.current = cleanups;

    if (containerRef.current) {
      containerRef.current.innerHTML = "";
      containerRef.current.appendChild(video);
    }

    const vs = await handle.attach(video);
    playerRef.current = { handle, video, vs };

    return handle;
  }, [destroyPlayer, destroyManualSession, addLog]);

  // ─── Actions ──────────────────────────────────────────────

  const handleCacheAndPlay = useCallback(async () => {
    if (!MSE_SUPPORTED) {
      addLog("abort", "Browser does not support MSE for H.264 MP4");
      return;
    }

    try {
      const handle = await createAndMountPlayer();
      setCaching(true);
      setVideoMode("cache");
      addLog("play", "Cache & Play — downloading and streaming simultaneously");
      await handle.play();
    } catch (err) {
      addLog("abort", `MSE setup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [createAndMountPlayer, addLog]);

  const handleStartCache = useCallback(() => {
    const vs = getOrCreateSession();
    vs.startCaching();
    setCaching(true);
    addLog("fetch", "Progressive caching started");
  }, [getOrCreateSession, addLog]);

  const handlePauseCache = useCallback(() => {
    vsRef.current?.stopCaching();
    playerRef.current?.vs?.stopCaching();
    setCaching(false);
    addLog("abort", "Caching paused");
  }, [addLog]);

  const handlePlay = useCallback(async () => {
    if (!MSE_SUPPORTED) {
      addLog("abort", "Browser does not support MSE for H.264 MP4");
      return;
    }

    try {
      const handle = await createAndMountPlayer();
      setCaching(true);
      setVideoMode("cache");
      addLog(
        "play",
        `Playing from cache — cache.stream() handles caching & playback`,
      );
      await handle.play();
    } catch (err) {
      addLog("abort", `MSE setup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [createAndMountPlayer, addLog]);

  const handlePlayDirect = useCallback(() => {
    destroyPlayer();
    const container = containerRef.current;
    if (!container) return;
    container.innerHTML = "";
    const video = document.createElement("video");
    video.src = VIDEO_URL;
    video.controls = true;
    video.autoplay = true;
    video.style.width = "100%";
    video.style.height = "auto";
    video.style.display = "block";
    video.style.borderRadius = "var(--radius)";
    video.style.backgroundColor = "#000";
    container.appendChild(video);
    setVideoMode("direct");
    addLog("play", "Playing directly from server (browser range requests)");
  }, [destroyPlayer, addLog]);

  const handleResume = useCallback(async () => {
    const vs = getOrCreateSession();
    const session = vs.session;
    const total = session.totalSize ?? 0;

    if (total === 0) {
      addLog("fetch", "Probing server...");
      await session.requestRange(0, CHUNK_SIZE);
      await refreshStatsFromSession(session);
      return;
    }

    addLog("resume", `Fetching all missing ranges of ${fmtBytes(total)}`);
    const countBefore = networkCountRef.current;
    await session.requestRange(0, total);
    const fetches = networkCountRef.current - countBefore;
    addLog("complete", `Done — ${fetches} range request${fetches !== 1 ? "s" : ""} for gaps only`);
    await refreshStatsFromSession(session);
  }, [getOrCreateSession, addLog, refreshStatsFromSession]);

  const handleSeek = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const vs = getOrCreateSession();
      const total = vs.session.totalSize ?? stats.totalSize;
      if (total === 0) return;

      const bytePos = Math.floor((parseInt(e.target.value, 10) / 1000) * total);
      const end = Math.min(bytePos + CHUNK_SIZE, total);
      setPosition(bytePos);

      const hadRange = await vs.session.hasRange(bytePos, end);
      await vs.session.requestRange(bytePos, end);

      if (hadRange) {
        cacheHitCountRef.current++;
        addLog("cache-hit", `${fmtBytes(bytePos)}–${fmtBytes(end)} from cache`);
      } else {
        addLog("fetch", `${fmtBytes(bytePos)}–${fmtBytes(end)} from network`);
      }

      await refreshStatsFromSession(vs.session);
    },
    [getOrCreateSession, stats.totalSize, addLog, refreshStatsFromSession],
  );

  const handleAbort = useCallback(() => {
    vsRef.current?.stopCaching();
    vsRef.current?.session.abort();
    if (playerRef.current?.vs) {
      playerRef.current.vs.stopCaching();
      playerRef.current.vs.session.abort();
    }
    setCaching(false);
    addLog("abort", "Aborted all in-flight requests");
  }, [addLog]);

  const handleReset = useCallback(() => {
    destroyPlayer();
    destroyManualSession();
    cacheRef.current.destroy();
    cacheRef.current = createMediaCache({
      name: "streaming-demo",
      storage: new MemoryStorageAdapter(),
    });
    networkCountRef.current = 0;
    cacheHitCountRef.current = 0;
    setCaching(false);
    setPosition(0);
    setStats(EMPTY_STATS);
    setLog([]);
    setVideoMode("none");
    setAppendedUpTo(0);
  }, [destroyPlayer, destroyManualSession]);

  const handleReplayFromCache = useCallback(() => {
    destroyPlayer();
    destroyManualSession();

    networkCountRef.current = 0;
    cacheHitCountRef.current = 0;
    setPosition(0);
    setAppendedUpTo(0);
    if (videoMode === "cache") setVideoMode("none");

    const vs = getOrCreateSession();
    vs.startCaching();
    setCaching(true);
    addLog("fetch", "Replay — re-walking entire file (data persists in storage)");
  }, [destroyPlayer, destroyManualSession, getOrCreateSession, addLog, videoMode]);

  // ─── Derived values ───────────────────────────────────────

  const totalSize = stats.totalSize;
  const sliderValue = totalSize > 0 ? Math.round((position / totalSize) * 1000) : 0;
  const isFullyCached = stats.cachedPercent >= 99.9;
  const hasData = stats.cachedBytes > 0;
  const videoActive = videoMode !== "none";

  return (
    <div>
      <div className="page-header">
        <h1>Streaming Range Cache</h1>
        <p>
          Real video file (H.264 MP4, 720p). Cache it progressively via range
          requests, then play — even while caching is still running. Built
          on <code>cache.stream()</code> — one call handles MSE, fMP4 transmuxing,
          buffer-window feeding, seek recovery, and stall detection automatically.
        </p>
      </div>

      {/* Video Player */}
      <div className="card">
        <h2>
          Video Player
          {videoMode === "cache" && (
            <span
              style={{
                fontSize: 13,
                fontWeight: 400,
                marginLeft: 12,
                color: "var(--success)",
              }}
            >
              {caching ? "Streaming from Cache (live)" : "Playing from Cache"}
            </span>
          )}
          {videoMode === "direct" && (
            <span
              style={{
                fontSize: 13,
                fontWeight: 400,
                marginLeft: 12,
                color: "var(--warning)",
              }}
            >
              Playing from Server
            </span>
          )}
        </h2>
        <div
          ref={containerRef}
          style={{
            width: "100%",
            maxWidth: 854,
            borderRadius: "var(--radius)",
            background: "#000",
            display: videoActive ? "block" : "none",
          }}
        />
        {!videoActive && (
          <div
            style={{
              width: "100%",
              height: 270,
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius)",
              display: "flex",
              flexDirection: "column",
              alignItems: "center",
              justifyContent: "center",
              color: "var(--text-secondary)",
              fontSize: 14,
              gap: 8,
            }}
          >
            <span>Press "Cache &amp; Play" — one button, download and playback at once</span>
            {!MSE_SUPPORTED && (
              <span style={{ color: "var(--danger)", fontSize: 12 }}>
                MSE for H.264 MP4 is not supported in this browser.
              </span>
            )}
          </div>
        )}
      </div>

      {/* Controls */}
      <div className="card">
        <h2>Controls</h2>
        <div style={{ display: "flex", gap: 8, marginBottom: 16, flexWrap: "wrap" }}>
          <button
            className="btn btn-primary"
            onClick={handleCacheAndPlay}
            disabled={!MSE_SUPPORTED || (caching && videoMode === "cache")}
            style={{ fontWeight: 700 }}
          >
            Cache &amp; Play
          </button>
          {!caching ? (
            <button className="btn btn-secondary" onClick={handleStartCache}>
              {position > 0 && !isFullyCached ? "Resume Caching" : "Cache Video"}
            </button>
          ) : (
            <button className="btn btn-secondary" onClick={handlePauseCache}>
              Pause Caching
            </button>
          )}
          <button
            className="btn btn-primary"
            onClick={handlePlay}
            disabled={!hasData || !MSE_SUPPORTED}
            title={
              !MSE_SUPPORTED
                ? "MSE not supported"
                : !hasData
                  ? "Cache some data first"
                  : caching
                    ? "Play while caching — the crown jewel"
                    : "Play from cached data"
            }
          >
            Play
          </button>
          <button className="btn btn-secondary" onClick={handlePlayDirect}>
            Play Direct
          </button>
          <button className="btn btn-secondary" onClick={handleResume}>
            Download All
          </button>
          <button
            className="btn btn-secondary"
            onClick={handleReplayFromCache}
            disabled={!hasData}
          >
            Replay Cache Walk
          </button>
          <button className="btn btn-secondary" onClick={handleAbort}>
            Abort
          </button>
          <button className="btn btn-danger" onClick={handleReset}>
            Reset
          </button>
        </div>

        {/* Cache position slider */}
        <div style={{ marginBottom: 4 }}>
          <label style={{ fontSize: 13, color: "var(--text-secondary)" }}>
            Cache position: {fmtBytes(position)}
            {totalSize > 0 ? ` / ${fmtBytes(totalSize)}` : ""}
          </label>
          <input
            type="range"
            min={0}
            max={1000}
            value={sliderValue}
            onChange={handleSeek}
            disabled={totalSize === 0}
            style={{ width: "100%", marginTop: 4 }}
          />
        </div>
      </div>

      {/* Buffer Bar */}
      <div className="card">
        <h2>Range Buffer</h2>
        <BufferBar
          ranges={stats.ranges}
          totalSize={totalSize}
          position={position}
          appendedUpTo={appendedUpTo}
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
          <span>{totalSize > 0 ? fmtBytes(totalSize) : "—"}</span>
        </div>
      </div>

      {/* Stats */}
      <div className="card">
        <h2>Statistics</h2>
        <div className="metric-grid">
          <StatCard label="Total Size" value={totalSize > 0 ? fmtBytes(totalSize) : "—"} />
          <StatCard label="Cached" value={fmtBytes(stats.cachedBytes)} />
          <StatCard
            label="Cached %"
            value={`${stats.cachedPercent.toFixed(1)}%`}
            highlight={isFullyCached}
          />
          <StatCard label="Network GETs" value={String(stats.networkRequests)} />
          <StatCard label="Cache Hits" value={String(stats.cacheHits)} />
          <StatCard label="Ranges" value={String(stats.ranges.length)} />
        </div>
      </div>

      {/* Request Log */}
      <div className="card">
        <h2>Range Request Log</h2>
        <div className="event-log" style={{ maxHeight: 300 }}>
          {log.length === 0 && (
            <div style={{ color: "var(--text-secondary)", padding: 8 }}>
              Press "Cache Video" to begin...
            </div>
          )}
          {log.map((entry) => (
            <div key={entry.id} className="event-log-item">
              <span className="event-type" style={{ color: logColor(entry.type) }}>
                {entry.type}
              </span>
              <span style={{ color: "var(--text-secondary)", fontSize: 11, minWidth: 90 }}>
                {entry.time}
              </span>
              <span className="event-key">{entry.detail}</span>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

// ─── Sub-components ─────────────────────────────────────────

function BufferBar({
  ranges,
  totalSize,
  position,
  appendedUpTo,
}: {
  ranges: ByteRange[];
  totalSize: number;
  position: number;
  appendedUpTo: number;
}) {
  if (totalSize <= 0) {
    return (
      <div
        style={{
          height: 36,
          background: "var(--bg)",
          borderRadius: "var(--radius)",
          border: "1px solid var(--border)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          fontSize: 12,
          color: "var(--text-secondary)",
        }}
      >
        Waiting for probe...
      </div>
    );
  }

  const playheadPct = Math.min((position / totalSize) * 100, 100);
  const appendPct = Math.min((appendedUpTo / totalSize) * 100, 100);

  return (
    <div
      style={{
        position: "relative",
        height: 36,
        background: "var(--bg)",
        borderRadius: "var(--radius)",
        border: "1px solid var(--border)",
        overflow: "hidden",
      }}
    >
      {/* Cached ranges (blue) */}
      {ranges.map((r, i) => {
        const left = (r.start / totalSize) * 100;
        const width = ((r.end - r.start) / totalSize) * 100;
        return (
          <div
            key={i}
            style={{
              position: "absolute",
              top: 0,
              bottom: 0,
              left: `${left}%`,
              width: `${width}%`,
              background: "var(--accent)",
              opacity: 0.4,
              transition: "width 0.1s ease, left 0.1s ease",
            }}
          />
        );
      })}
      {/* Player feed position (green line) */}
      {appendedUpTo > 0 && (
        <div
          style={{
            position: "absolute",
            top: 0,
            bottom: 0,
            left: `${appendPct}%`,
            width: 2,
            background: "var(--success)",
            zIndex: 3,
            transition: "left 0.08s linear",
          }}
        />
      )}
      {/* Cache write position (red line) */}
      <div
        style={{
          position: "absolute",
          top: 0,
          bottom: 0,
          left: `${playheadPct}%`,
          width: 2,
          background: "var(--danger)",
          zIndex: 2,
          transition: "left 0.08s linear",
        }}
      />
    </div>
  );
}

function StatCard({
  label,
  value,
  highlight,
}: {
  label: string;
  value: string;
  highlight?: boolean;
}) {
  return (
    <div className="metric-card">
      <div className="metric-label">{label}</div>
      <div
        className="metric-value"
        style={highlight ? { color: "var(--success)" } : undefined}
      >
        {value}
      </div>
    </div>
  );
}

function logColor(type: LogEntry["type"]): string {
  switch (type) {
    case "fetch":
      return "var(--accent)";
    case "cache-hit":
      return "var(--success)";
    case "seek":
      return "var(--warning)";
    case "complete":
      return "var(--success)";
    case "abort":
      return "var(--danger)";
    case "resume":
      return "var(--accent)";
    case "play":
      return "var(--success)";
  }
}
