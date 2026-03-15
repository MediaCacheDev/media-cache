import { useState, useEffect, useRef, useCallback } from "react";
import { cache } from "../cache.ts";
import type { CacheEvent } from "media-cache-core";

interface LogEntry {
  id: number;
  event: CacheEvent;
  time: string;
}

let nextId = 0;

export function EventSystemPage() {
  const [events, setEvents] = useState<LogEntry[]>([]);
  const [filter, setFilter] = useState<string>("all");
  const logRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const allTypes = [
      "mediaRequested",
      "downloadStarted",
      "downloadProgress",
      "downloadCompleted",
      "downloadFailed",
      "downloadCancelled",
      "cacheHit",
      "cacheMiss",
      "cacheStored",
      "cacheEvicted",
      "cacheExpired",
      "cacheInvalidated",
      "cacheCleared",
      "cacheSyncOrphaned",
      "cacheSyncCompleted",
      "error",
    ] as const;

    const unsubs = allTypes.map((type) =>
      cache.on(type, (event: CacheEvent) => {
        setEvents((prev) => [
          {
            id: nextId++,
            event,
            time: new Date(event.timestamp).toLocaleTimeString(),
          },
          ...prev.slice(0, 99),
        ]);
      })
    );

    return () => unsubs.forEach((fn) => fn());
  }, []);

  useEffect(() => {
    logRef.current?.scrollTo(0, 0);
  }, [events.length]);

  const filteredEvents =
    filter === "all" ? events : events.filter((e) => e.event.type === filter);

  const handleFetch = useCallback(async () => {
    const assets = [
      "/api/media/image-1.jpg",
      "/api/media/image-2.jpg",
      "/api/media/image-3.jpg",
    ];
    const url = assets[Math.floor(Math.random() * assets.length)];
    try {
      await cache.get(url);
    } catch (err) {
      console.error("[EventSystem] fetch failed:", err);
    }
  }, []);

  const eventTypes = [
    "all",
    ...new Set(events.map((e) => e.event.type)),
  ];

  return (
    <div>
      <div className="page-header">
        <h1>Event System</h1>
        <p>
          Watch all cache events in real-time. Every cache operation fires events
          that you can subscribe to in your application.
        </p>
      </div>

      <div className="card">
        <h2>Generate Events</h2>
        <div className="btn-group">
          <button className="btn btn-primary" onClick={handleFetch}>
            Fetch Random Asset
          </button>
          <button className="btn btn-secondary" onClick={() => cache.clear()}>
            Clear Cache
          </button>
          <button className="btn btn-secondary" onClick={() => setEvents([])}>
            Clear Log
          </button>
        </div>
      </div>

      <div className="card">
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0 }}>Event Log ({filteredEvents.length})</h2>
          <select
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            style={{
              background: "var(--bg)",
              border: "1px solid var(--border)",
              borderRadius: "var(--radius)",
              padding: "6px 10px",
              color: "var(--text)",
              fontSize: 13,
            }}
          >
            {eventTypes.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>
        <div className="event-log" ref={logRef} style={{ maxHeight: 400 }}>
          {filteredEvents.length === 0 ? (
            <div style={{ color: "var(--text-secondary)", padding: 8 }}>
              No events yet. Click "Fetch Random Asset" to generate some.
            </div>
          ) : (
            filteredEvents.map((entry) => (
              <div key={entry.id} className="event-log-item">
                <span style={{ color: "var(--text-secondary)", minWidth: 80 }}>
                  {entry.time}
                </span>
                <span className="event-type">{entry.event.type}</span>
                <span className="event-key">{entry.event.key}</span>
              </div>
            ))
          )}
        </div>
      </div>

      <div className="card">
        <h2>Event Types Reference</h2>
        <div style={{ fontSize: 13, lineHeight: 1.8 }}>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 2fr", gap: "4px 16px" }}>
            <strong>mediaRequested</strong><span style={{ color: "var(--text-secondary)" }}>Fired when cache.get() is called</span>
            <strong>downloadStarted</strong><span style={{ color: "var(--text-secondary)" }}>Network fetch has begun</span>
            <strong>downloadProgress</strong><span style={{ color: "var(--text-secondary)" }}>Bytes received during download</span>
            <strong>downloadCompleted</strong><span style={{ color: "var(--text-secondary)" }}>Download finished successfully</span>
            <strong>downloadFailed</strong><span style={{ color: "var(--text-secondary)" }}>Download encountered an error</span>
            <strong>cacheHit</strong><span style={{ color: "var(--text-secondary)" }}>Data served from cache</span>
            <strong>cacheMiss</strong><span style={{ color: "var(--text-secondary)" }}>Data not found in cache</span>
            <strong>cacheStored</strong><span style={{ color: "var(--text-secondary)" }}>New entry written to cache</span>
            <strong>cacheEvicted</strong><span style={{ color: "var(--text-secondary)" }}>Entry removed by eviction policy</span>
            <strong>cacheInvalidated</strong><span style={{ color: "var(--text-secondary)" }}>Entry manually invalidated</span>
            <strong>cacheCleared</strong><span style={{ color: "var(--text-secondary)" }}>Entire cache cleared</span>
          </div>
        </div>
      </div>
    </div>
  );
}
