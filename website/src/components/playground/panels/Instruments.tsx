/**
 * The four instruments, as tabs so they never reset out from under the stage.
 *
 * Request log and Events are ours; Metrics and Storage are `useCacheState()`
 * rendered more or less verbatim, because the snapshot the library already
 * publishes is the thing worth showing.
 */

import React, { useMemo, useState } from "react";
import { useCacheState } from "media-cache/react";

import type { LogEntry } from "../origin";
import { formatBytes, formatPercent, type StorageId } from "../state";
import { STORAGE_LABELS } from "../state";
import type { PanelEvent } from "../types";
import styles from "../playground.module.css";

type TabId = "log" | "events" | "metrics" | "storage";

const TABS: { id: TabId; label: string }[] = [
  // "Server" earns its place: every other panel is the client's view, and the
  // whole point of the page is which of these lines never happen.
  { id: "log", label: "Server request log" },
  { id: "events", label: "Events" },
  { id: "metrics", label: "Metrics" },
  { id: "storage", label: "Storage" },
];

interface Props {
  log: LogEntry[];
  events: PanelEvent[];
  onClearLog(): void;
  onClearEvents(): void;
  storageLabel: StorageId;
}

export function Instruments({
  log,
  events,
  onClearLog,
  onClearEvents,
  storageLabel,
}: Props) {
  const [tab, setTab] = useState<TabId>("log");

  return (
    <section className={styles.instruments}>
      <nav className={styles.instrumentTabs} aria-label="Instruments">
        {TABS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className={styles.instrumentTab}
            data-active={tab === entry.id}
            onClick={() => setTab(entry.id)}
          >
            {entry.label}
            {entry.id === "log" && log.length > 0 && (
              <span className={styles.count}>{log.length}</span>
            )}
          </button>
        ))}
      </nav>

      <div className={styles.instrumentBody}>
        {tab === "log" && <RequestLog log={log} onClear={onClearLog} />}
        {tab === "events" && <Events events={events} onClear={onClearEvents} />}
        {tab === "metrics" && <Metrics />}
        {tab === "storage" && <Storage storageLabel={storageLabel} />}
      </div>
    </section>
  );
}

function RequestLog({ log, onClear }: { log: LogEntry[]; onClear(): void }) {
  if (log.length === 0) {
    return (
      <Empty>
        The server saw nothing. On a warm cache that is the correct and
        interesting result - press play or reload the gallery and see whether
        this stays empty.
      </Empty>
    );
  }

  return (
    <>
      <PanelBar count={`${log.length} requests reached the server`} onClear={onClear} />
      <ol className={styles.logList}>
        {log
          .slice()
          .reverse()
          .map((entry) => (
            <li key={entry.id} className={styles.logRow} data-failed={entry.status === 0}>
              <span className={styles.logPath}>
                <span className={styles.method}>{entry.method}</span>
                {entry.path}
              </span>
              <span className={styles.logMeta}>
                <span data-status={statusClass(entry.status)}>
                  {entry.status === 0 ? entry.note ?? "failed" : entry.status}
                </span>
                {entry.range && <code>{entry.range}</code>}
                <span>{formatBytes(entry.bytes)}</span>
                <span>{entry.ms} ms</span>
              </span>
            </li>
          ))}
      </ol>
    </>
  );
}

function Events({ events, onClear }: { events: PanelEvent[]; onClear(): void }) {
  const [filter, setFilter] = useState<string>("all");

  const types = useMemo(
    () => Array.from(new Set(events.map((e) => e.type))).sort(),
    [events],
  );
  const shown = filter === "all" ? events : events.filter((e) => e.type === filter);

  if (events.length === 0) {
    return (
      <Empty>
        Nothing yet. Cache events land here as they fire - for video too, which
        raises the same <code>cache.on()</code> events as anything else.
        Alongside them sit the stream handle's own events (phase changes,
        seeks), which are playback concerns the cache has no opinion about.
      </Empty>
    );
  }

  return (
    <>
      <PanelBar count={`${events.length} events`} onClear={onClear}>
        <select
          className={styles.select}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          aria-label="Filter events"
        >
          <option value="all">All types</option>
          {types.map((type) => (
            <option key={type} value={type}>
              {type}
            </option>
          ))}
        </select>
      </PanelBar>
      <ol className={styles.logList}>
        {shown
          .slice()
          .reverse()
          .map((event, index) => (
            <li key={`${event.timestamp}-${index}`} className={styles.logRow}>
              <span className={styles.logPath}>
                <span className={styles.eventType} data-source={event.source}>
                  {event.type}
                </span>
                <code className={styles.muted}>{event.cacheKey}</code>
              </span>
              {event.detail && (
                <span className={styles.logMeta}>
                  <span>{event.detail}</span>
                </span>
              )}
            </li>
          ))}
      </ol>
    </>
  );
}

function Metrics() {
  const { metrics, queue, activeCount } = useCacheState();
  const rows: [string, string][] = [
    ["Requests", String(metrics.totalRequests)],
    ["Hits / misses", `${metrics.cacheHits} / ${metrics.cacheMisses}`],
    ["Hit rate", formatPercent(metrics.hitRate)],
    ["Downloaded", formatBytes(metrics.totalBytesDownloaded)],
    ["Served from cache", formatBytes(metrics.totalBytesServedFromCache)],
    [
      "Bandwidth saved",
      // `bandwidthSavedPercent` is a 0..1 fraction like `hitRate`, not a
      // percentage. Rounding it directly reported a 50% saving as "1%".
      `${formatBytes(metrics.bandwidthSaved)} (${formatPercent(
        metrics.bandwidthSavedPercent,
      )})`,
    ],
    ["Avg cache latency", `${Math.round(metrics.avgCacheLatencyMs)} ms`],
    ["Avg network latency", `${Math.round(metrics.avgNetworkLatencyMs)} ms`],
    ["Errors / retries", `${metrics.totalErrors} / ${metrics.totalRetries}`],
    // The headline pair for negative caching: how many requests never left,
    // and how many assets are currently inside a suppression window.
    ["Suppressed requests", String(metrics.suppressedRequests)],
    ["Active failures", String(metrics.activeFailures)],
    ["Active / queued", `${activeCount} / ${queue.queued}`],
  ];

  return (
    <>
      <dl className={styles.metricGrid}>
        {rows.map(([label, value]) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{value}</dd>
          </div>
        ))}
      </dl>
      <p className={styles.footnote}>
        Video counts here too. A streaming session is one request - so the hit
        rate means the same thing for a video as for an image, rather than one
        video's dozens of range fetches drowning out everything else - while
        each range it pulls is counted as its own download, so the byte totals
        move as playback proceeds.
      </p>
    </>
  );
}

function Storage({ storageLabel }: { storageLabel: StorageId }) {
  const { entries } = useCacheState();
  const rows = Object.values(entries);
  const total = rows.reduce((sum, entry) => sum + (entry.size ?? 0), 0);

  return (
    <>
      <PanelBar
        count={`${rows.length} entries · ${formatBytes(total)} in ${
          STORAGE_LABELS[storageLabel]
        }`}
      />
      {rows.length === 0 ? (
        <Empty>
          Nothing stored yet. Fetch an image, load the JSON, or play the video -
          a streamed video shows up here too, sized by how much of it is
          actually on disk, which grows as it buffers.
        </Empty>
      ) : (
        <ol className={styles.logList}>
          {rows.map((entry) => (
            <li key={entry.cacheKey} className={styles.logRow}>
              <span className={styles.logPath}>{entry.cacheKey}</span>
              <span className={styles.logMeta}>
                <span>{formatBytes(entry.size ?? 0)}</span>
                {entry.contentType && <code>{entry.contentType}</code>}
              </span>
            </li>
          ))}
        </ol>
      )}
    </>
  );
}

function PanelBar({
  count,
  onClear,
  children,
}: {
  count: string;
  onClear?: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div className={styles.panelBar}>
      <span className={styles.muted}>{count}</span>
      <span className={styles.panelBarActions}>
        {children}
        {onClear && (
          <button type="button" className={styles.linkButton} onClick={onClear}>
            Clear
          </button>
        )}
      </span>
    </div>
  );
}

function Empty({ children }: { children: React.ReactNode }) {
  return <p className={styles.empty}>{children}</p>;
}

function statusClass(status: number): string {
  if (status === 0) return "failed";
  if (status >= 500) return "server-error";
  if (status >= 400) return "client-error";
  if (status === 304) return "not-modified";
  return "ok";
}
