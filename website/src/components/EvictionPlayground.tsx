/**
 * Interactive eviction playground - an extended port of the Configurator's
 * "Live Eviction Preview", which came from the demo site's own Configurator
 * page. That package (`js/demo-site`) has since been deleted; this and the
 * docs Playground are what replaced it, so there is no upstream to sync with.
 *
 * Lets readers compare the three built-in eviction strategies (decay / LRU /
 * LFU) on a live, editable set of cache entries:
 *   - switch strategy and watch the ranking re-sort
 *   - tune the decay half-life, cache budget, and size/age weights
 *   - add and delete files, and nudge each file's size / last-access / hits /
 *     trend / age with +/- steppers
 *   - advance a simulated clock and watch how each policy *responds to ongoing
 *     usage*: files with a live access "trend" keep earning hits while idle
 *     files go stale. Decay blends recency + frequency and re-ranks; LFU can
 *     hoard a once-popular-but-now-dead file forever; LRU ignores popularity.
 *
 * Why "trend"? Uniform aging (every file getting older by the same amount, with
 * no new accesses) provably preserves the ranking of *all three* policies - so
 * time travel only teaches something when files differ in ongoing activity.
 *
 * The scoring mirrors the real engine (`packages/media-cache/src/
 * eviction-policy.ts`): decay accumulates +1 per access with exponential
 * time-decay, then multiplies by optional size/age weight factors.
 */
import React, { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { IconType } from "react-icons";
import {
  LuBell,
  LuChartColumn,
  LuCheck,
  LuClapperboard,
  LuFileArchive,
  LuFileCode,
  LuFileJson,
  LuFilePlus,
  LuFlame,
  LuHistory,
  LuLibrary,
  LuMinus,
  LuPalette,
  LuPause,
  LuPlay,
  LuPlus,
  LuPopcorn,
  LuRotateCcw,
  LuTrendingDown,
  LuX,
} from "react-icons/lu";
import styles from "./EvictionPlayground.module.css";

/** How fast auto-play advances the simulated clock, and where it stops. */
const PLAY_INTERVAL_MS = 1250;
const MAX_DAYS = 180;
/** How long the dial takes to sweep for a manual step or reset. */
const STEP_SWEEP_MS = 450;

type Policy = "decay" | "lru" | "lfu";

interface Entry {
  id: string;
  name: string;
  icon: IconType;
  /** File size in MB. */
  sizeMB: number;
  /** Time since the last read, in days (at the current clock). */
  lastAccessDaysAgo: number;
  /** Total number of `cache.get()` hits accumulated so far. */
  accessCount: number;
  /** When the entry was first cached (days ago). */
  createdDaysAgo: number;
  /** Ongoing access trend, hits/day. `0` = idle (abandoned). Drives how the
   *  entry evolves as the simulated clock advances. */
  accessesPerDay: number;
}

/**
 * A curated storyline: every archetype behaves differently under the three
 * policies, and the differences *widen* as the clock advances.
 *  - hot tiny assets → kept by everyone
 *  - actively-used media → decay + LRU keep; LFU is slow to trust them
 *  - once-viral, now-dead media → LFU hoards forever; decay + LRU let go
 *  - brand-new but trending → LFU evicts early; decay keeps
 *  - big idle media / old archives → evicted as they go stale
 */
const DEFAULT_ENTRIES: Omit<Entry, "id">[] = [
  { name: "app-shell.js", icon: LuFileCode, sizeMB: 0.3, lastAccessDaysAgo: 0.01, accessCount: 4000, createdDaysAgo: 120, accessesPerDay: 60 },
  { name: "ui-icons.svg", icon: LuPalette, sizeMB: 0.05, lastAccessDaysAgo: 0.02, accessCount: 2600, createdDaysAgo: 90, accessesPerDay: 40 },
  { name: "notify-sound.mp3", icon: LuBell, sizeMB: 0.5, lastAccessDaysAgo: 0.1, accessCount: 300, createdDaysAgo: 40, accessesPerDay: 5 },
  { name: "live-scores.json", icon: LuFileJson, sizeMB: 0.1, lastAccessDaysAgo: 0.05, accessCount: 180, createdDaysAgo: 20, accessesPerDay: 25 },
  { name: "daily-briefing.mp4", icon: LuClapperboard, sizeMB: 55, lastAccessDaysAgo: 0.2, accessCount: 30, createdDaysAgo: 9, accessesPerDay: 6 },
  { name: "new-trailer.mp4", icon: LuPopcorn, sizeMB: 80, lastAccessDaysAgo: 0.3, accessCount: 12, createdDaysAgo: 2, accessesPerDay: 12 },
  { name: "viral-reel.mp4", icon: LuFlame, sizeMB: 95, lastAccessDaysAgo: 3, accessCount: 1500, createdDaysAgo: 25, accessesPerDay: 0 },
  { name: "meme-pack.zip", icon: LuFileArchive, sizeMB: 60, lastAccessDaysAgo: 8, accessCount: 600, createdDaysAgo: 18, accessesPerDay: 0 },
  { name: "study-archive.pdf", icon: LuLibrary, sizeMB: 25, lastAccessDaysAgo: 40, accessCount: 3, createdDaysAgo: 60, accessesPerDay: 0 },
];

const DAY_MS = 86_400_000;

let idCounter = 0;
const nextId = () => `entry-${++idCounter}`;
const seedEntries = (): Entry[] => DEFAULT_ENTRIES.map((e) => ({ ...e, id: nextId() }));

/**
 * Project a base (today) entry forward `dayOffset` days. Everything gets older;
 * entries with a live trend keep earning accesses (count grows, last-access
 * stays recent) while idle entries go stale (last-access recedes). Fully
 * deterministic in `dayOffset`, so ±1-day is reversible.
 */
function ageEntry(base: Entry, dayOffset: number): Entry {
  const createdDaysAgo = base.createdDaysAgo + dayOffset;
  if (base.accessesPerDay > 0 && dayOffset > 0) {
    return {
      ...base,
      createdDaysAgo,
      accessCount: base.accessCount + Math.round(base.accessesPerDay * dayOffset),
      lastAccessDaysAgo: base.lastAccessDaysAgo, // still being used → stays recent
    };
  }
  return {
    ...base,
    createdDaysAgo,
    lastAccessDaysAgo: base.lastAccessDaysAgo + dayOffset, // idle → recedes into the past
  };
}

/**
 * Decay score as the engine would compute it: each access adds +1.0, the
 * running score decays exponentially between accesses, then decays once more
 * from the last access up to "now". Accesses are spread evenly across the
 * entry's active window (creation → last access). Uses the closed-form
 * geometric sum so large hit counts stay fast.
 */
function simulateDecayScore(e: Entry, lambda: number): number {
  if (e.accessCount <= 0) return 0;
  const createdMs = e.createdDaysAgo * DAY_MS;
  const lastAccessMs = e.lastAccessDaysAgo * DAY_MS;
  const activeWindowMs = createdMs - lastAccessMs;

  const n = e.accessCount;
  let score: number;
  if (n === 1 || activeWindowMs <= 0) {
    score = 1.0;
  } else {
    const interval = activeWindowMs / (n - 1);
    const r = Math.exp(-lambda * interval);
    // Σ_{k=0}^{n-1} r^k - the loop `score = score*r + 1` in closed form.
    score = 1 - r < 1e-12 ? n : (1 - Math.pow(r, n)) / (1 - r);
  }
  score *= Math.exp(-lambda * lastAccessMs);
  return score;
}

function scoreEntry(e: Entry, policy: Policy, lambda: number, sizeWeight: number, ageWeight: number): number {
  if (policy === "lru") return -e.lastAccessDaysAgo; // oldest access = lowest = evict first
  if (policy === "lfu") return e.accessCount; // fewest hits = lowest = evict first
  let score = simulateDecayScore(e, lambda);
  if (sizeWeight !== 0) score *= Math.exp(sizeWeight * e.sizeMB);
  if (ageWeight !== 0) score *= Math.exp(ageWeight * e.createdDaysAgo);
  return score;
}

interface Ranked {
  entry: Entry;
  base: Entry;
  score: number;
  rank: number;
  wouldEvict: boolean;
}

function formatScore(score: number): string {
  if (Math.abs(score) >= 1000) return score.toFixed(0);
  if (Math.abs(score) >= 1) return score.toFixed(2);
  if (Math.abs(score) >= 0.01) return score.toFixed(4);
  if (score === 0) return "0";
  return score.toExponential(2);
}

function fmtSize(mb: number): string {
  if (mb >= 1) return `${mb % 1 === 0 ? mb : mb.toFixed(1)} MB`;
  return `${(mb * 1024).toFixed(0)} KB`;
}

function fmtDays(days: number): string {
  if (days < 0.05) return "just now";
  if (days < 1) return `${(days * 24).toFixed(0)}h ago`;
  return `${days % 1 === 0 ? days : days.toFixed(1)}d ago`;
}

function fmtTrend(rate: number): string {
  return rate <= 0 ? "idle" : `${rate % 1 === 0 ? rate : rate.toFixed(1)}/day`;
}

// Dynamic knob explainers - mirror the multiplier the engine applies
// (score × exp(weight × value)), so the worked examples update live.
function describeSizeWeight(w: number): string {
  if (w === 0) return "Neutral - file size has no effect on the score.";
  const x10 = Math.exp(w * 10).toFixed(2);
  const x50 = Math.exp(w * 50).toFixed(2);
  return w > 0
    ? `Positive → larger files are protected. A 10 MB file's score is multiplied by ${x10}×, a 50 MB file by ${x50}× (less likely to be evicted).`
    : `Negative → larger files are penalized. A 10 MB file's score is multiplied by ${x10}×, a 50 MB file by ${x50}× (more likely to be evicted).`;
}
function describeAgeWeight(w: number): string {
  if (w === 0) return "Neutral - entry age has no effect on the score.";
  const x7 = Math.exp(w * 7).toFixed(2);
  const x30 = Math.exp(w * 30).toFixed(2);
  return w > 0
    ? `Positive → older entries are protected. A 7-day-old entry's score is multiplied by ${x7}×, a 30-day-old entry by ${x30}× (less likely to be evicted).`
    : `Negative → older entries are penalized. A 7-day-old entry's score is multiplied by ${x7}×, a 30-day-old entry by ${x30}× (more likely to be evicted).`;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

const POLICIES: { id: Policy; label: string; icon: IconType; blurb: string }[] = [
  { id: "decay", label: "Decay", icon: LuTrendingDown, blurb: "time-weighted frequency - recent + frequent wins" },
  { id: "lru", label: "LRU", icon: LuHistory, blurb: "least-recently-used - evicts the oldest access first" },
  { id: "lfu", label: "LFU", icon: LuChartColumn, blurb: "least-frequently-used - evicts the fewest hits first" },
];

function Glyph({ icon: Icon, className }: { icon: IconType; className?: string }): ReactNode {
  return <Icon className={className ? `${styles.glyph} ${className}` : styles.glyph} aria-hidden="true" />;
}

/** One run of the dial: `n` changes per run so the SVG remounts and its animation restarts. */
interface Sweep {
  n: number;
  ms: number;
  reverse: boolean;
}

/** Clock face whose hand sweeps a full turn per simulated day, filling the dial behind it. */
function ClockDial({ sweep, active }: { sweep: Sweep | null; active: boolean }): ReactNode {
  const className = [
    styles.clock,
    active && styles.clockActive,
    sweep && styles.clockSweeping,
    sweep?.reverse && styles.clockReverse,
  ]
    .filter(Boolean)
    .join(" ");
  return (
    <svg
      key={sweep?.n ?? 0}
      className={className}
      style={sweep ? ({ "--ev-sweep-ms": `${sweep.ms}ms` } as React.CSSProperties) : undefined}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <circle className={styles.clockFill} cx="12" cy="12" r="4.5" pathLength={100} />
      <circle className={styles.clockFace} cx="12" cy="12" r="10" />
      <line className={styles.clockHand} x1="12" y1="12" x2="12" y2="4.5" />
      <circle className={styles.clockHub} cx="12" cy="12" r="1.25" />
    </svg>
  );
}

const POLICY_CAPTION: Record<Policy, string> = {
  decay:
    "Decay blends everything: hits accrue value, then fade by recency (Last access) spread across the entry's lifetime (Age) - so all columns move the needle.",
  lru: "LRU ranks by Last access only (recency). Size, hits, trend and Age don't change its order - that's the point of the comparison.",
  lfu: "LFU ranks by Hits only (frequency). Size, last access, trend and Age don't change its order.",
};

/** Compact numeric stepper: `-  value  +` with clamping. */
function Stepper({
  value,
  onChange,
  step,
  min = 0,
  max = Infinity,
  format,
  width,
  ariaLabel,
  disabled = false,
}: {
  value: number;
  onChange: (next: number) => void;
  step: number;
  min?: number;
  max?: number;
  format?: (v: number) => string;
  width?: number;
  ariaLabel: string;
  disabled?: boolean;
}): ReactNode {
  const clamp = (v: number) => Math.min(max, Math.max(min, round2(v)));
  return (
    <span className={`${styles.stepper} ${disabled ? styles.stepperDisabled : ""}`}>
      <button
        type="button"
        className={styles.stepBtn}
        onClick={() => onChange(clamp(value - step))}
        disabled={disabled || value <= min}
        aria-label={`Decrease ${ariaLabel}`}
      >
        <Glyph icon={LuMinus} />
      </button>
      <span className={styles.stepValue} style={width ? { minWidth: width } : undefined}>
        {format ? format(value) : value}
      </span>
      <button
        type="button"
        className={styles.stepBtn}
        onClick={() => onChange(clamp(value + step))}
        disabled={disabled || value >= max}
        aria-label={`Increase ${ariaLabel}`}
      >
        <Glyph icon={LuPlus} />
      </button>
    </span>
  );
}

export default function EvictionPlayground(): ReactNode {
  const [entries, setEntries] = useState<Entry[]>(seedEntries);
  const [policy, setPolicy] = useState<Policy>("decay");
  const [halfLifeDays, setHalfLifeDays] = useState(7);
  const [maxSizeMB, setMaxSizeMB] = useState(280);
  const [sizeWeight, setSizeWeight] = useState(0);
  const [ageWeight, setAgeWeight] = useState(0);
  const [dayOffset, setDayOffset] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [sweep, setSweep] = useState<Sweep | null>(null);

  const isDecay = policy === "decay";
  const travelling = dayOffset > 0;

  const startSweep = useCallback((ms: number, reverse = false) => {
    setSweep((s) => ({ n: (s?.n ?? 0) + 1, ms, reverse }));
  }, []);

  // Auto-play: tick the clock forward one day at a time, stopping at MAX_DAYS.
  // Each day restarts the dial's sweep, so the hand lands on 12 as the day ticks.
  useEffect(() => {
    if (!playing) return;
    startSweep(PLAY_INTERVAL_MS);
    const t = setInterval(() => {
      setDayOffset((d) => Math.min(MAX_DAYS, d + 1));
      startSweep(PLAY_INTERVAL_MS);
    }, PLAY_INTERVAL_MS);
    return () => clearInterval(t);
  }, [playing, startSweep]);
  useEffect(() => {
    if (playing && dayOffset >= MAX_DAYS) {
      setPlaying(false);
      setSweep(null);
    }
  }, [playing, dayOffset]);

  const togglePlay = useCallback(() => {
    if (playing) setSweep(null);
    setPlaying(!playing);
  }, [playing]);

  // Manual clock control always stops playback so the two don't fight.
  const stepClock = useCallback(
    (delta: number) => {
      setPlaying(false);
      setDayOffset((d) => Math.min(MAX_DAYS, Math.max(0, d + delta)));
      startSweep(STEP_SWEEP_MS, delta < 0);
    },
    [startSweep],
  );
  const resetClock = useCallback(() => {
    setPlaying(false);
    setDayOffset(0);
    startSweep(STEP_SWEEP_MS, true);
  }, [startSweep]);

  const ranked = useMemo<Ranked[]>(() => {
    const lambda = Math.LN2 / (halfLifeDays * DAY_MS);
    const scored = entries.map((base) => {
      const entry = ageEntry(base, dayOffset);
      return { base, entry, score: scoreEntry(entry, policy, lambda, sizeWeight, ageWeight) };
    });
    scored.sort((a, b) => a.score - b.score);

    const totalMB = scored.reduce((s, e) => s + e.entry.sizeMB, 0);
    const needToEvictMB = Math.max(0, totalMB - maxSizeMB);
    let evictedMB = 0;
    return scored.map((s, i) => {
      const wouldEvict = evictedMB < needToEvictMB;
      if (wouldEvict) evictedMB += s.entry.sizeMB;
      return { ...s, rank: i + 1, wouldEvict };
    });
  }, [entries, dayOffset, policy, halfLifeDays, sizeWeight, ageWeight, maxSizeMB]);

  const totalMB = useMemo(() => entries.reduce((s, e) => s + e.sizeMB, 0), [entries]);
  const evicted = ranked.filter((r) => r.wouldEvict);
  const evictedMB = evicted.reduce((s, r) => s + r.entry.sizeMB, 0);
  const overBudget = totalMB > maxSizeMB;
  const maxScore = Math.max(...ranked.map((r) => Math.abs(r.score)), 0.001);

  // ─── mutations ──────────────────────────────────────────────────────────────
  // Edits are expressed in *displayed* (projected) units and inverted back onto
  // the day-0 base entry, so the steppers behave identically whether the clock
  // is at "today" or advanced into the future.
  const setField = useCallback(
    (
      id: string,
      field: "sizeMB" | "lastAccessDaysAgo" | "accessCount" | "accessesPerDay" | "createdDaysAgo",
      shown: number,
    ) => {
      setEntries((prev) =>
        prev.map((b) => {
          if (b.id !== id) return b;
          const active = b.accessesPerDay > 0 && dayOffset > 0;
          const next = { ...b };
          switch (field) {
            case "sizeMB": // size doesn't age → base === shown
              next.sizeMB = Math.max(0.01, shown);
              break;
            case "accessesPerDay": // trend doesn't age
              next.accessesPerDay = Math.max(0, shown);
              break;
            case "createdDaysAgo": // shown = base + dayOffset
              next.createdDaysAgo = Math.max(0, shown - dayOffset);
              break;
            case "lastAccessDaysAgo": // active files stay recent; idle files receded
              next.lastAccessDaysAgo = Math.max(0, active ? shown : shown - dayOffset);
              break;
            case "accessCount": // active files accrued rate·dayOffset extra hits
              next.accessCount = Math.max(
                0,
                Math.round(active ? shown - Math.round(b.accessesPerDay * dayOffset) : shown),
              );
              break;
          }
          // A file can't have been accessed before it existed:
          // createdDaysAgo (older) must stay ≥ lastAccessDaysAgo (newer).
          if (next.createdDaysAgo < next.lastAccessDaysAgo) {
            if (field === "createdDaysAgo") next.lastAccessDaysAgo = next.createdDaysAgo;
            else next.createdDaysAgo = next.lastAccessDaysAgo;
          }
          return next;
        }),
      );
    },
    [dayOffset],
  );

  const deleteEntry = useCallback((id: string) => {
    setEntries((prev) => prev.filter((e) => e.id !== id));
  }, []);

  const addEntry = useCallback(() => {
    setEntries((prev) => [
      ...prev,
      {
        id: nextId(),
        name: `new-file-${prev.length + 1}.bin`,
        icon: LuFilePlus,
        sizeMB: 10,
        lastAccessDaysAgo: 1,
        accessCount: 10,
        createdDaysAgo: 10,
        accessesPerDay: 2,
      },
    ]);
  }, []);

  const resetAll = useCallback(() => {
    setEntries(seedEntries());
    setPolicy("decay");
    setHalfLifeDays(7);
    setMaxSizeMB(280);
    setSizeWeight(0);
    setAgeWeight(0);
    setDayOffset(0);
    setPlaying(false);
    setSweep(null);
  }, []);

  return (
    <div className={styles.root}>
      {/* Strategy switch */}
      <div className={styles.policyRow} role="tablist" aria-label="Eviction strategy">
        {POLICIES.map((p) => (
          <button
            key={p.id}
            type="button"
            role="tab"
            aria-selected={policy === p.id}
            className={`${styles.policyBtn} ${policy === p.id ? styles.policyBtnActive : ""}`}
            onClick={() => setPolicy(p.id)}
          >
            <Glyph icon={p.icon} className={styles.policyIcon} />
            <span>
              <strong>{p.label}</strong>
              <em className={styles.policyBlurb}>{p.blurb}</em>
            </span>
          </button>
        ))}
      </div>

      {/* Knobs */}
      <div className={styles.knobs}>
        <label className={styles.knob}>
          <span>Cache budget</span>
          <Stepper value={maxSizeMB} onChange={setMaxSizeMB} step={50} min={0} max={2000} format={(v) => `${v} MB`} width={72} ariaLabel="cache budget" />
        </label>
        <label className={`${styles.knob} ${!isDecay ? styles.knobDisabled : ""}`}>
          <span>Half-life {!isDecay && <em>(decay only)</em>}</span>
          <Stepper value={halfLifeDays} onChange={setHalfLifeDays} step={1} min={1} max={365} format={(v) => `${v} d`} width={56} ariaLabel="decay half-life in days" />
        </label>
        <label className={`${styles.knob} ${!isDecay ? styles.knobDisabled : ""}`}>
          <span>Size weight {!isDecay && <em>(decay only)</em>}</span>
          <Stepper value={sizeWeight} onChange={setSizeWeight} step={0.01} min={-0.5} max={0.5} format={(v) => v.toFixed(2)} width={56} ariaLabel="size weight" />
        </label>
        <label className={`${styles.knob} ${!isDecay ? styles.knobDisabled : ""}`}>
          <span>Age weight {!isDecay && <em>(decay only)</em>}</span>
          <Stepper value={ageWeight} onChange={setAgeWeight} step={0.01} min={-0.5} max={0.5} format={(v) => v.toFixed(2)} width={56} ariaLabel="age weight" />
        </label>
      </div>

      {/* Decay formula + live knob explainers */}
      {isDecay && (
        <div className={styles.decayExplainer}>
          <div className={styles.formula}>
            <span className={styles.formulaTitle}>How the decay score is computed</span>
            <code className={styles.formulaBody}>
              score = ( Σ<sub>hits</sub> e<sup>−λ·Δt</sup> ) · e<sup>w_size · sizeMB</sup> · e<sup>w_age · ageDays</sup>
            </code>
            <span className={styles.formulaWhere}>
              λ = ln 2 / half-life = ln 2 / {halfLifeDays} day{halfLifeDays === 1 ? "" : "s"} · Δt = time since each
              access · lowest score is evicted first
            </span>
          </div>
          <ul className={styles.knobHints}>
            <li>
              <strong>Half-life · {halfLifeDays}d -</strong> how quickly unused entries lose their score. After{" "}
              {halfLifeDays} day{halfLifeDays === 1 ? "" : "s"} without access, an entry's base score drops to 50%.
            </li>
            <li>
              <strong>Size weight · {sizeWeight.toFixed(2)} -</strong> {describeSizeWeight(sizeWeight)}
            </li>
            <li>
              <strong>Age weight · {ageWeight.toFixed(2)} -</strong> {describeAgeWeight(ageWeight)}
            </li>
          </ul>
        </div>
      )}

      {/* Time machine */}
      <div className={styles.timeBar}>
        <div className={styles.timeLabel}>
          <ClockDial sweep={sweep} active={playing} />
          <span>
            Simulated clock: <strong>{travelling ? `now + ${dayOffset} day${dayOffset === 1 ? "" : "s"}` : "today"}</strong>
          </span>
        </div>
        <div className={styles.timeBtns}>
          <button
            type="button"
            className={`${styles.timeBtn} ${playing ? styles.timeBtnPlaying : ""}`}
            onClick={togglePlay}
            disabled={!playing && dayOffset >= MAX_DAYS}
            aria-label={playing ? "Pause auto-play" : "Play auto-play"}
          >
            <Glyph icon={playing ? LuPause : LuPlay} />
            {playing ? "Pause" : "Play"}
          </button>
          <button type="button" className={styles.timeBtn} onClick={() => stepClock(-1)} disabled={dayOffset === 0}>
            − 1 day
          </button>
          <button type="button" className={styles.timeBtn} onClick={() => stepClock(1)} disabled={dayOffset >= MAX_DAYS}>
            + 1 day
          </button>
          <button type="button" className={styles.timeBtn} onClick={() => stepClock(7)} disabled={dayOffset >= MAX_DAYS}>
            + 1 week
          </button>
          <button type="button" className={styles.timeBtnGhost} onClick={resetClock} disabled={dayOffset === 0}>
            <Glyph icon={LuRotateCcw} />
            today
          </button>
        </div>
        <p className={styles.timeHint}>
          Advance or play the clock: files with a live trend keep earning hits and stay recent, while idle
          files go stale. Watch Decay re-rank as usage shifts - while LFU keeps hoarding a once-popular,
          now-dead file. You can edit any file at any point in time.
        </p>
      </div>

      {/* Summary */}
      <div className={styles.summary}>
        <span>
          <strong>{totalMB.toFixed(0)} MB</strong> cached (today) / <strong>{maxSizeMB} MB</strong> budget
        </span>
        {overBudget ? (
          <span className={styles.summaryEvict}>
            {evictedMB.toFixed(0)} MB across {evicted.length} file{evicted.length === 1 ? "" : "s"} would be evicted{travelling ? ` at now + ${dayOffset}d` : ""}
          </span>
        ) : (
          <span className={styles.summaryOk}>within budget - nothing evicted</span>
        )}
      </div>

      {/* Table */}
      <div className={styles.table}>
        <div className={`${styles.row} ${styles.rowHeader}`}>
          <span className={styles.cRank}>#</span>
          <span className={styles.cName}>File</span>
          <span className={styles.cNum} title="File size on disk.">Size</span>
          <span className={styles.cNum} title="Recency - time since this entry was last read. Drives LRU, and decay's fade-to-now.">
            Last access
          </span>
          <span className={styles.cNum} title="Total cache.get() hits so far. Drives LFU.">Hits</span>
          <span className={styles.cNum} title="Ongoing access rate (hits/day). Idle = abandoned. Drives how the entry evolves as the clock advances.">
            Trend
          </span>
          <span className={styles.cNum} title="Lifetime - time since this entry was first cached. Sets decay's access-spread window and the optional age weight.">
            Age
          </span>
          <span className={styles.cScore}>Score</span>
          <span className={styles.cDel} />
        </div>
        {ranked.map((r, i) => {
          const barWidth = Math.max(2, (Math.abs(r.score) / maxScore) * 100);
          const showCutoff = r.wouldEvict && i < ranked.length - 1 && !ranked[i + 1].wouldEvict;
          const e = r.entry; // projected values for display
          const id = r.base.id;
          return (
            <React.Fragment key={id}>
              <div className={`${styles.row} ${r.wouldEvict ? styles.rowEvict : styles.rowKeep}`}>
                <span className={styles.cRank}>{r.wouldEvict ? <Glyph icon={LuX} /> : r.rank}</span>
                <span className={styles.cName}>
                  <Glyph icon={e.icon} className={styles.fileIcon} />
                  <span className={styles.fileName}>{e.name}</span>
                </span>
                <span className={styles.cNum}>
                  <Stepper value={e.sizeMB} onChange={(v) => setField(id, "sizeMB", v)} step={e.sizeMB < 1 ? 0.1 : 5} min={0.01} format={fmtSize} width={48} ariaLabel={`${e.name} size`} />
                </span>
                <span className={styles.cNum}>
                  <Stepper value={e.lastAccessDaysAgo} onChange={(v) => setField(id, "lastAccessDaysAgo", v)} step={1} min={0} format={fmtDays} width={58} ariaLabel={`${e.name} last access`} />
                </span>
                <span className={styles.cNum}>
                  <Stepper value={e.accessCount} onChange={(v) => setField(id, "accessCount", v)} step={e.accessCount >= 100 ? 50 : 5} min={0} width={38} ariaLabel={`${e.name} hits`} />
                </span>
                <span className={styles.cNum}>
                  <Stepper value={e.accessesPerDay} onChange={(v) => setField(id, "accessesPerDay", v)} step={1} min={0} format={fmtTrend} width={46} ariaLabel={`${e.name} trend`} />
                </span>
                <span className={styles.cNum}>
                  <Stepper value={e.createdDaysAgo} onChange={(v) => setField(id, "createdDaysAgo", v)} step={1} min={0} format={(v) => `${v}d`} width={32} ariaLabel={`${e.name} age`} />
                </span>
                <span className={styles.cScore}>
                  <span className={styles.scoreBar} style={{ width: `${barWidth}%` }} />
                  <span className={styles.scoreVal}>{formatScore(r.score)}</span>
                </span>
                <span className={styles.cDel}>
                  <button type="button" className={styles.delBtn} onClick={() => deleteEntry(id)} aria-label={`Delete ${e.name}`} title={`Delete ${e.name}`}>
                    <Glyph icon={LuX} />
                  </button>
                </span>
              </div>
              {showCutoff && (
                <div className={styles.cutoff}>
                  <span className={styles.cutoffLine} />
                  <span className={styles.cutoffLabel}>eviction cutoff · {maxSizeMB} MB budget</span>
                  <span className={styles.cutoffLine} />
                </div>
              )}
            </React.Fragment>
          );
        })}
        {ranked.length === 0 && <div className={styles.empty}>No files - add one below.</div>}
      </div>

      <p className={styles.caption}>{POLICY_CAPTION[policy]}</p>

      {/* Footer actions */}
      <div className={styles.actions}>
        <button type="button" className={styles.addBtn} onClick={addEntry}>
          <Glyph icon={LuPlus} />
          Add a file
        </button>
        <button type="button" className={styles.resetBtn} onClick={resetAll}>
          Reset
        </button>
        <span className={styles.legend}>
          <span><Glyph icon={LuX} className={styles.legendEvict} /> evicted</span>
          <span><Glyph icon={LuCheck} className={styles.legendKeep} /> kept</span>
        </span>
      </div>
    </div>
  );
}
