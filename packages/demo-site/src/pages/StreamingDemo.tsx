import { useState, useCallback, useRef, useEffect } from "react";
import {
  RangeStore,
  MemoryStorageAdapter,
  CacheEventEmitter,
} from "media-cache-core";
import { createStreamingSession } from "media-cache-core/video";
import type { StreamingSession } from "media-cache-core/video";
import type { ByteRange } from "media-cache-core";

const VIDEO_URL = "/api/media/manta.webm";
const VIDEO_KEY = "manta.webm";
const CHUNK_SIZE = 131_072; // 128 KB per tick
const MSE_MIME = 'video/webm; codecs="vp9"';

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
  // Caching state
  const [caching, setCaching] = useState(false);
  const [position, setPosition] = useState(0);
  const [stats, setStats] = useState<Stats>(EMPTY_STATS);
  const [log, setLog] = useState<LogEntry[]>([]);

  // Video playback state
  const [videoSrc, setVideoSrc] = useState<string | null>(null);
  const [videoMode, setVideoMode] = useState<"none" | "cache" | "direct">("none");
  const [mseReady, setMseReady] = useState(false);

  // Refs — caching infrastructure
  const sessionRef = useRef<StreamingSession | null>(null);
  const storageRef = useRef(new MemoryStorageAdapter());
  const rangeStoreRef = useRef(new RangeStore(storageRef.current));
  const emitterRef = useRef(new CacheEventEmitter());
  const cacheTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const networkCountRef = useRef(0);
  const cacheHitCountRef = useRef(0);
  const logIdRef = useRef(0);
  const videoRef = useRef<HTMLVideoElement>(null);

  // Refs — MSE playback
  const mediaSourceRef = useRef<MediaSource | null>(null);
  const sourceBufferRef = useRef<SourceBuffer | null>(null);
  const appendedUpToRef = useRef(0);
  const feedTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const mseUrlRef = useRef<string | null>(null);

  // ─── Shared utilities ───────────────────────────────────

  const addLog = useCallback((type: LogEntry["type"], detail: string) => {
    setLog((prev) => [
      { id: ++logIdRef.current, time: ts(), type, detail },
      ...prev.slice(0, 199),
    ]);
  }, []);

  const refreshStats = useCallback(async () => {
    const s = sessionRef.current;
    if (!s) return;
    const ranges = await s.getBufferedRanges();
    const totalSize = s.totalSize ?? 0;
    const cachedBytes = ranges.reduce((sum, r) => sum + (r.end - r.start), 0);
    setStats({
      totalSize,
      cachedBytes,
      cachedPercent: totalSize > 0 ? (cachedBytes / totalSize) * 100 : 0,
      networkRequests: networkCountRef.current,
      cacheHits: cacheHitCountRef.current,
      ranges,
    });
  }, []);

  const getOrCreateSession = useCallback((): StreamingSession => {
    if (!sessionRef.current) {
      const boundFetch = window.fetch.bind(window);
      const trackedFetcher = async (url: string, init?: RequestInit): Promise<Response> => {
        if (init?.method !== "HEAD") networkCountRef.current++;
        return boundFetch(url, init);
      };
      sessionRef.current = createStreamingSession(
        VIDEO_KEY,
        VIDEO_URL,
        rangeStoreRef.current,
        trackedFetcher,
        emitterRef.current,
        { probeSize: CHUNK_SIZE },
      );
    }
    return sessionRef.current;
  }, []);

  const fetchChunk = useCallback(
    async (start: number, end: number, logType: LogEntry["type"] = "fetch") => {
      const session = getOrCreateSession();
      const hadRange = await session.hasRange(start, end);
      await session.requestRange(start, end);
      if (hadRange) {
        cacheHitCountRef.current++;
        addLog("cache-hit", `${fmtBytes(start)}–${fmtBytes(end)} from cache`);
      } else {
        addLog(logType, `${fmtBytes(start)}–${fmtBytes(end)} from network`);
      }
      await refreshStats();
    },
    [getOrCreateSession, addLog, refreshStats],
  );

  // ─── Progressive caching loop ───────────────────────────

  useEffect(() => {
    if (!caching) {
      if (cacheTimerRef.current) {
        clearInterval(cacheTimerRef.current);
        cacheTimerRef.current = null;
      }
      return;
    }

    let busy = false;

    cacheTimerRef.current = setInterval(async () => {
      if (busy) return;
      busy = true;
      try {
        const session = getOrCreateSession();
        let total = session.totalSize ?? 0;

        if (total === 0) {
          await fetchChunk(0, CHUNK_SIZE);
          total = session.totalSize ?? 0;
          if (total > 0) setPosition(Math.min(CHUNK_SIZE, total));
          return;
        }

        setPosition((prev) => {
          if (prev >= total) {
            setCaching(false);
            addLog("complete", "Full video cached");
            return prev;
          }
          const next = Math.min(prev + CHUNK_SIZE, total);
          fetchChunk(prev, next).then(() => {
            if (next >= total) {
              setCaching(false);
              addLog("complete", "Full video cached");
            }
          });
          return next;
        });
      } finally {
        busy = false;
      }
    }, 120);

    return () => {
      if (cacheTimerRef.current) {
        clearInterval(cacheTimerRef.current);
        cacheTimerRef.current = null;
      }
    };
  }, [caching, getOrCreateSession, fetchChunk, addLog]);

  // ─── MSE feed loop ─────────────────────────────────────
  // Runs independently of caching. Reads contiguous data from
  // the RangeStore starting at appendedUpTo and appends it to
  // the SourceBuffer. When caching and feeding run together,
  // the player plays while the download progresses.

  const stopFeedLoop = useCallback(() => {
    if (feedTimerRef.current) {
      clearInterval(feedTimerRef.current);
      feedTimerRef.current = null;
    }
  }, []);

  const startFeedLoop = useCallback(() => {
    stopFeedLoop();

    feedTimerRef.current = setInterval(async () => {
      const sb = sourceBufferRef.current;
      const ms = mediaSourceRef.current;
      const session = sessionRef.current;
      if (!sb || !ms || !session || sb.updating) return;
      if (ms.readyState !== "open") return;

      const total = session.totalSize ?? 0;
      const from = appendedUpToRef.current;

      // All data has been appended
      if (total > 0 && from >= total) {
        try { ms.endOfStream(); } catch { /* already ended */ }
        stopFeedLoop();
        addLog("play", "All data fed to player — stream complete");
        return;
      }

      // Find contiguous cached data starting at 'from'
      const ranges = await session.getBufferedRanges();
      const covering = ranges.find((r) => r.start <= from && r.end > from);
      if (!covering) return; // data at 'from' not yet cached — wait

      const chunkEnd = Math.min(covering.end, from + CHUNK_SIZE);
      if (chunkEnd <= from) return;

      const data = await session.readRange(from, chunkEnd);
      if (!data || data.byteLength === 0) return;

      try {
        sb.appendBuffer(data);
        appendedUpToRef.current = chunkEnd;
      } catch (err) {
        console.error("[StreamingDemo] appendBuffer error:", err);
      }
    }, 80);
  }, [stopFeedLoop, addLog]);

  // Clean up MSE on unmount
  useEffect(() => {
    return () => {
      stopFeedLoop();
      if (mseUrlRef.current) URL.revokeObjectURL(mseUrlRef.current);
    };
  }, [stopFeedLoop]);

  // ─── MSE teardown helper ────────────────────────────────

  const teardownMse = useCallback(() => {
    stopFeedLoop();
    if (mediaSourceRef.current?.readyState === "open") {
      try {
        if (sourceBufferRef.current) {
          mediaSourceRef.current.removeSourceBuffer(sourceBufferRef.current);
        }
        mediaSourceRef.current.endOfStream();
      } catch { /* already closed */ }
    }
    sourceBufferRef.current = null;
    mediaSourceRef.current = null;
    appendedUpToRef.current = 0;
    if (mseUrlRef.current) {
      URL.revokeObjectURL(mseUrlRef.current);
      mseUrlRef.current = null;
    }
    setMseReady(false);
  }, [stopFeedLoop]);

  // ─── Actions ──────────────────────────────────────────────

  const handleStartCache = useCallback(() => {
    getOrCreateSession();
    setCaching(true);
    addLog("fetch", "Progressive caching started");
  }, [getOrCreateSession, addLog]);

  const handleCacheAndPlay = useCallback(() => {
    if (!MSE_SUPPORTED) {
      addLog("abort", "Browser does not support MSE for WebM/VP9");
      return;
    }

    // Start caching
    getOrCreateSession();
    setCaching(true);

    // Set up MSE immediately — the feed loop will wait for data
    teardownMse();
    const ms = new MediaSource();
    mediaSourceRef.current = ms;
    const url = URL.createObjectURL(ms);
    mseUrlRef.current = url;

    ms.addEventListener("sourceopen", () => {
      try {
        const sb = ms.addSourceBuffer(MSE_MIME);
        sourceBufferRef.current = sb;
        appendedUpToRef.current = 0;
        setMseReady(true);
        startFeedLoop();
      } catch (err) {
        addLog("abort", `SourceBuffer error: ${String(err)}`);
      }
    });

    setVideoSrc(url);
    setVideoMode("cache");
    addLog("play", "Cache & Play — downloading and streaming simultaneously");
  }, [getOrCreateSession, teardownMse, startFeedLoop, addLog]);

  const handlePauseCache = useCallback(() => {
    setCaching(false);
    addLog("abort", "Caching paused");
  }, [addLog]);

  const handlePlay = useCallback(() => {
    if (!MSE_SUPPORTED) {
      addLog("abort", "Browser does not support MSE for WebM/VP9");
      return;
    }

    const session = sessionRef.current;
    if (!session || !session.totalSize) {
      addLog("abort", "No data cached yet — start caching first");
      return;
    }

    teardownMse();

    const ms = new MediaSource();
    mediaSourceRef.current = ms;
    const url = URL.createObjectURL(ms);
    mseUrlRef.current = url;

    ms.addEventListener("sourceopen", () => {
      try {
        const sb = ms.addSourceBuffer(MSE_MIME);
        sourceBufferRef.current = sb;
        appendedUpToRef.current = 0;
        setMseReady(true);
        startFeedLoop();
      } catch (err) {
        addLog("abort", `SourceBuffer error: ${String(err)}`);
      }
    });

    setVideoSrc(url);
    setVideoMode("cache");
    addLog(
      "play",
      caching
        ? "Playing while caching — streaming from cache as it fills"
        : `Playing from cache (${stats.cachedPercent.toFixed(0)}% available)`,
    );
  }, [teardownMse, startFeedLoop, addLog, caching, stats.cachedPercent]);

  const handlePlayDirect = useCallback(() => {
    teardownMse();
    setVideoSrc(VIDEO_URL);
    setVideoMode("direct");
    addLog("play", "Playing directly from server (browser range requests)");
  }, [teardownMse, addLog]);

  const handleResume = useCallback(async () => {
    const session = getOrCreateSession();
    const total = session.totalSize ?? 0;
    if (total === 0) {
      addLog("fetch", "Probing server...");
      await fetchChunk(0, CHUNK_SIZE);
      return;
    }
    addLog("resume", `Resuming — fetching only missing ranges of ${fmtBytes(total)}`);
    const countBefore = networkCountRef.current;
    await fetchChunk(0, total, "resume");
    const fetches = networkCountRef.current - countBefore;
    addLog("complete", `Done — ${fetches} range request${fetches !== 1 ? "s" : ""} for gaps only`);
  }, [getOrCreateSession, addLog, fetchChunk]);

  const handleSeek = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const total = sessionRef.current?.totalSize ?? stats.totalSize;
      if (total === 0) return;
      const bytePos = Math.floor((parseInt(e.target.value, 10) / 1000) * total);
      setPosition(bytePos);
      addLog("seek", `Seeked to ${fmtBytes(bytePos)}`);
      const end = Math.min(bytePos + CHUNK_SIZE, total);
      await fetchChunk(bytePos, end, "seek");
    },
    [stats.totalSize, fetchChunk, addLog],
  );

  const handleAbort = useCallback(async () => {
    if (sessionRef.current) sessionRef.current.abort();
    setCaching(false);
    sessionRef.current = null;
    addLog("abort", "Aborted all in-flight requests");
    await refreshStats();
  }, [addLog, refreshStats]);

  const handleReset = useCallback(() => {
    if (sessionRef.current) sessionRef.current.abort();
    sessionRef.current = null;
    teardownMse();
    storageRef.current = new MemoryStorageAdapter();
    rangeStoreRef.current = new RangeStore(storageRef.current);
    networkCountRef.current = 0;
    cacheHitCountRef.current = 0;
    setCaching(false);
    setPosition(0);
    setStats(EMPTY_STATS);
    setLog([]);
    setVideoSrc(null);
    setVideoMode("none");
  }, [teardownMse]);

  const handleReplayFromCache = useCallback(() => {
    networkCountRef.current = 0;
    cacheHitCountRef.current = 0;
    setPosition(0);
    setCaching(true);
    addLog("fetch", "Replay — every chunk should be a cache hit");
  }, [addLog]);

  const totalSize = stats.totalSize;
  const sliderValue = totalSize > 0 ? Math.round((position / totalSize) * 1000) : 0;
  const isFullyCached = stats.cachedPercent >= 99.9;
  const hasData = stats.cachedBytes > 0;

  return (
    <div>
      <div className="page-header">
        <h1>Streaming Range Cache</h1>
        <p>
          Real video file (VP9 WebM, 1080p). Cache it progressively via range
          requests, then play — even while caching is still running. The
          player feeds from the cache as it fills. Replay is instant, zero
          network.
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
        {videoSrc ? (
          <video
            ref={videoRef}
            src={videoSrc}
            controls
            autoPlay
            style={{
              width: "100%",
              maxHeight: 480,
              borderRadius: "var(--radius)",
              background: "#000",
            }}
          />
        ) : (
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
                MSE for WebM/VP9 is not supported in this browser. Use Chrome or
                Firefox.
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
          appendedUpTo={appendedUpToRef.current}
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
