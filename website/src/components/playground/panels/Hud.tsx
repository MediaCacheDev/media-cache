/**
 * One line: requests, bytes, hit rate, saved.
 *
 * Sticky under the stage on a phone, and that is the whole reason it exists —
 * cause and effect have to stay on screen together while you scroll down to a
 * control and change it. The full instruments are below; this is the summary
 * you never lose sight of.
 */

import React from "react";
import { useCacheState } from "media-cache/react";

import type { LogEntry } from "../origin";
import { formatBytes, formatPercent } from "../state";
import styles from "../playground.module.css";

export function Hud({ log }: { log: LogEntry[] }) {
  const { metrics } = useCacheState();
  const originBytes = log.reduce((total, entry) => total + entry.bytes, 0);

  return (
    <div className={styles.hud} role="status">
      <span className={styles.hudItem}>
        <strong>{log.length}</strong> origin requests
      </span>
      <span className={styles.hudItem}>
        <strong>{formatBytes(originBytes)}</strong> over the wire
      </span>
      <span className={styles.hudItem}>
        <strong>{formatPercent(metrics.hitRate)}</strong> hit rate
      </span>
      <span className={styles.hudItem}>
        <strong>{formatBytes(metrics.bandwidthSaved)}</strong> saved
      </span>
    </div>
  );
}
