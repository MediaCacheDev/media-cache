/**
 * The four instruments, as tabs so they never reset out from under the stage.
 *
 * Request log and Events are ours; Metrics and Storage are `useCacheState()`
 * rendered more or less verbatim, because the snapshot the library already
 * publishes is the thing worth showing.
 */

import React, { useMemo, useState } from "react";
import { useCacheState } from "media-cache/react";
import type { CacheEvent } from "media-cache";

import type { LogEntry } from "../origin";
import { formatBytes, formatPercent, type StorageId } from "../state";
import { STORAGE_LABELS } from "../state";
import styles from "../playground.module.css";

type TabId = "log" | "events" | "metrics" | "storage";

const TABS: { id: TabId; label: string }[] = [
  { id: "log", label: "Request log" },
  { id: "events", label: "Events" },
  { id: "metrics", label: "Metrics" },
  { id: "storage", label: "Storage" },
];

interface Props {
  log: LogEntry[];
  events: CacheEvent[];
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
        No requests. On a warm cache that is the correct and interesting
        result — press play or reload the gallery and see whether this stays
        empty.
      </Empty>
    );
  }

  return (
    <>
      <PanelBar count={`${log.length} requests`} onClear={onClear} />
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

function Events({ events, onClear }: { events: CacheEvent[]; onClear(): void }) {
  const [filter, setFilter] = useState<string>("all");

  const types = useMemo(
    () => Array.from(new Set(events.map((e) => e.type))).sort(),
    [events],
  );
  const shown = filter === "all" ? events : events.filter((e) => e.type === filter);

  if (events.length === 0) {
    return <Empty>Nothing yet. Every cache event lands here as it fires.</Empty>;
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
                <span className={styles.eventType}>{event.type}</span>
                <code className={styles.muted}>{event.key}</code>
              </span>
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
      `${formatBytes(metrics.bandwidthSaved)} (${Math.round(
        metrics.bandwidthSavedPercent,
      )}%)`,
    ],
    ["Avg cache latency", `${Math.round(metrics.avgCacheLatencyMs)} ms`],
    ["Avg network latency", `${Math.round(metrics.avgNetworkLatencyMs)} ms`],
    ["Errors / retries", `${metrics.totalErrors} / ${metrics.totalRetries}`],
    ["Active / queued", `${activeCount} / ${queue.queued}`],
  ];

  return (
    <dl className={styles.metricGrid}>
      {rows.map(([label, value]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>{value}</dd>
        </div>
      ))}
    </dl>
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
        <Empty>Nothing stored yet.</Empty>
      ) : (
        <ol className={styles.logList}>
          {rows.map((entry) => (
            <li key={entry.key} className={styles.logRow}>
              <span className={styles.logPath}>{entry.key}</span>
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
