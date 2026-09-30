/**
 * The docs' eviction playground, as a tab.
 *
 * Unlike the other stages this is not the live cache: which entry goes first
 * only becomes visible over days of simulated access, so it is the same
 * self-contained scoring model the docs page embeds.
 */

import React from "react";
import Link from "@docusaurus/Link";

import EvictionPlayground from "@site/src/components/EvictionPlayground";
import styles from "../playground.module.css";

export function EvictionStage() {
  return (
    <div className={styles.evictionStage}>
      <p className={styles.evictionIntro}>
        When the cache goes over its budget, entries are scored and the lowest
        scorers are evicted until it fits. Switch between <strong>Decay</strong>,{" "}
        <strong>LRU</strong> and <strong>LFU</strong>, nudge each file's hits and
        trend, then advance the clock and watch the rankings pull apart. This
        tab is a simulation rather than the live cache - the{" "}
        <Link to="/eviction-cleanup/eviction-playground">Eviction Playground</Link>{" "}
        guide walks through what to look for.
      </p>
      <EvictionPlayground />
    </div>
  );
}
