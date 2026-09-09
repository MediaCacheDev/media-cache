/**
 * Controls, grouped by what they actually do — which is the distinction the
 * design doc insists has to be visible or the playground lies.
 *
 *   - **Request** options have a per-request equivalent, so they apply to the
 *     next click with no rebuild.
 *   - **Cache** options are construction-time. Changing one arms Apply, which
 *     builds a new cache over the *same* storage — so your data survives, and
 *     that is the lesson rather than a caveat.
 *   - **Video** options are session-time: `cache.stream()` reads them when it
 *     opens, so changing one restarts the stream and keeps the bytes.
 *   - **Origin** options are not cache configuration at all; they are the
 *     server behaving differently.
 *
 * Collapsed accordion groups on a phone, one open at a time. Number inputs are
 * sliders with human units — nobody types 52428800 on a phone.
 */

import React, { useState } from "react";

import type { OriginKnobs } from "../origin";
import { DEMO_VIDEO_SECONDS } from "../origin/assets";
import {
  BROKEN_STATUS_CHOICES,
  FETCH_AHEAD_CHOICES,
  PREFETCH_CHOICES,
  STORAGE_LABELS,
  STRATEGIES,
  type BuildConfig,
  type RequestConfig,
  type StorageId,
  type VideoConfig,
} from "../state";
import styles from "../playground.module.css";

type GroupId = "request" | "cache" | "video" | "origin";

interface Props {
  draft: BuildConfig;
  applied: BuildConfig;
  dirty: boolean;
  request: RequestConfig;
  video: VideoConfig;
  /** The streaming knobs only do anything while the video stage is up. */
  showVideo: boolean;
  prefetching: boolean;
  knobs: OriginKnobs;
  onDraft(next: Partial<BuildConfig>): void;
  onRequest(next: Partial<RequestConfig>): void;
  onVideo(next: Partial<VideoConfig>): void;
  onPrefetchVideo(): void;
  onKnobs(next: Partial<OriginKnobs>): void;
  onApply(): void;
  onClear(): void;
}

export function Controls({
  draft,
  dirty,
  request,
  video,
  showVideo,
  prefetching,
  knobs,
  onDraft,
  onRequest,
  onVideo,
  onPrefetchVideo,
  onKnobs,
  onApply,
  onClear,
}: Props) {
  // Video first, because the video stage is what the playground opens on and
  // these are the knobs it exists to show.
  const [open, setOpen] = useState<GroupId | null>("video");
  const toggle = (id: GroupId) => setOpen((prev) => (prev === id ? null : id));
  // Leaving `open` alone rather than correcting it on the way out: the reader
  // gets the group back when they return to the stage it belongs to.
  const shown = open === "video" && !showVideo ? "request" : open;

  return (
    <div className={styles.controls}>
      <Group
        id="request"
        title="Request"
        subtitle="applies to the next click"
        open={shown === "request"}
        onToggle={toggle}
      >
        <Field label="Strategy">
          <select
            className={styles.select}
            value={request.strategy}
            onChange={(e) =>
              onRequest({ strategy: e.target.value as RequestConfig["strategy"] })
            }
          >
            {STRATEGIES.map((strategy) => (
              <option key={strategy} value={strategy}>
                {strategy}
              </option>
            ))}
          </select>
        </Field>

        <Field
          label="TTL"
          value={request.ttlSeconds === null ? "from headers" : `${request.ttlSeconds}s`}
        >
          <Slider
            min={0}
            max={300}
            step={10}
            value={request.ttlSeconds ?? 0}
            onChange={(seconds) =>
              onRequest({ ttlSeconds: seconds === 0 ? null : seconds })
            }
          />
        </Field>
      </Group>

      <Group
        id="cache"
        title="Cache"
        subtitle="needs a rebuild"
        open={shown === "cache"}
        onToggle={toggle}
      >
        <Field label="Storage">
          <select
            className={styles.select}
            value={draft.storage}
            onChange={(e) => onDraft({ storage: e.target.value as StorageId })}
          >
            {(Object.keys(STORAGE_LABELS) as StorageId[]).map((id) => (
              <option key={id} value={id}>
                {STORAGE_LABELS[id]}
              </option>
            ))}
          </select>
        </Field>

        <Field label="Max size" value={`${draft.maxSizeMB} MB`}>
          <Slider
            min={1}
            max={256}
            step={1}
            value={draft.maxSizeMB}
            onChange={(maxSizeMB) => onDraft({ maxSizeMB })}
          />
        </Field>

        <Field label="Eviction">
          <select
            className={styles.select}
            value={draft.evictionPolicy}
            onChange={(e) =>
              onDraft({
                evictionPolicy: e.target.value as BuildConfig["evictionPolicy"],
              })
            }
          >
            <option value="decay">decay</option>
            <option value="lru">lru</option>
            <option value="lfu">lfu</option>
          </select>
        </Field>

        <Field label="Concurrent downloads" value={String(draft.maxConcurrentDownloads)}>
          <Slider
            min={1}
            max={8}
            step={1}
            value={draft.maxConcurrentDownloads}
            onChange={(maxConcurrentDownloads) =>
              onDraft({ maxConcurrentDownloads })
            }
          />
        </Field>

        <label className={styles.toggle}>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={draft.negativeCache}
            onChange={(e) => onDraft({ negativeCache: e.target.checked })}
          />
          Negative cache
        </label>

        {draft.negativeCache && (
          <label className={styles.toggle}>
            <input
              type="checkbox"
              className={styles.checkbox}
              checked={draft.negativeCacheConsult}
              onChange={(e) => onDraft({ negativeCacheConsult: e.target.checked })}
            />
            &hellip; and suppress (<code>consult</code>)
          </label>
        )}

        <div className={styles.buttonRow}>
          <button
            type="button"
            className={styles.primaryButton}
            onClick={onApply}
            disabled={!dirty}
          >
            {dirty ? "Apply (keeps data)" : "Applied"}
          </button>
          <button type="button" className={styles.secondaryButton} onClick={onClear}>
            Clear entries
          </button>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => window.location.reload()}
          >
            Reload page
          </button>
        </div>
        <p className={styles.groupNote}>
          Apply builds a new cache over the same storage, so nothing is lost —
          which is why reloading the page replays from cache too. Try it.
        </p>
      </Group>

      {showVideo && (
        <Group
          id="video"
          title="Video"
          subtitle="applies to the next stream"
          open={shown === "video"}
          onToggle={toggle}
        >
          <Field
            label="Prefetch head"
            value={video.prefetchSeconds === 0 ? "probe only" : `${video.prefetchSeconds}s`}
          >
            <select
              className={styles.select}
              value={video.prefetchSeconds}
              onChange={(e) => onVideo({ prefetchSeconds: Number(e.target.value) })}
            >
              {PREFETCH_CHOICES.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {seconds === 0 ? "off" : `${seconds}s`}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Fetch ahead" value={`${video.fetchAheadSeconds}s`}>
            <select
              className={styles.select}
              value={video.fetchAheadSeconds}
              onChange={(e) => onVideo({ fetchAheadSeconds: Number(e.target.value) })}
            >
              {FETCH_AHEAD_CHOICES.map((seconds) => (
                <option key={seconds} value={seconds}>
                  {seconds}s{seconds >= DEMO_VIDEO_SECONDS ? " (the whole file)" : ""}
                </option>
              ))}
            </select>
          </Field>

          <Field label="Download mode">
            <select
              className={styles.select}
              value={video.downloadMode}
              onChange={(e) =>
                onVideo({ downloadMode: e.target.value as VideoConfig["downloadMode"] })
              }
            >
              <option value="progressive">progressive</option>
              <option value="full">full</option>
            </select>
          </Field>

          <div className={styles.buttonRow}>
            <button
              type="button"
              className={styles.secondaryButton}
              onClick={onPrefetchVideo}
              disabled={prefetching}
            >
              {prefetching ? "Prefetching…" : "Prefetch whole video"}
            </button>
          </div>

          <p className={styles.groupNote}>
            <strong>Fetch ahead</strong> is the window kept in front of the
            playhead, and it is why a seek past it has to fetch: at 10s on a{" "}
            {DEMO_VIDEO_SECONDS}s file, jumping to 60% lands in bytes nobody
            asked for yet. <strong>Full</strong> ignores the window and runs to
            the end of the file instead. <strong>Prefetch</strong> warms the
            whole thing with no player at all — the buffer bar fills without
            anything playing.
          </p>
        </Group>
      )}

      <Group
        id="origin"
        title="Origin"
        subtitle="the server, not the cache"
        open={shown === "origin"}
        onToggle={toggle}
      >
        <label className={styles.toggle}>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={knobs.offline}
            onChange={(e) => onKnobs({ offline: e.target.checked })}
          />
          Offline
        </label>

        <Field label="Broken asset answers">
          <select
            className={styles.select}
            value={knobs.brokenStatus}
            onChange={(e) => onKnobs({ brokenStatus: Number(e.target.value) })}
          >
            {BROKEN_STATUS_CHOICES.map((status) => (
              <option key={status} value={status}>
                {status}
                {status === 404 ? " — deterministic" : ""}
                {status === 503 ? " — transient" : ""}
                {status === 200 ? " — recovered" : ""}
              </option>
            ))}
          </select>
        </Field>

        <Field label="Latency" value={`${knobs.latencyMs} ms`}>
          <Slider
            min={0}
            max={1500}
            step={20}
            value={knobs.latencyMs}
            onChange={(latencyMs) => onKnobs({ latencyMs })}
          />
        </Field>

        <Field
          label="Bandwidth"
          value={knobs.throttleKbps === 0 ? "unthrottled" : `${knobs.throttleKbps} kbps`}
        >
          <Slider
            min={0}
            max={4000}
            step={100}
            value={knobs.throttleKbps}
            onChange={(throttleKbps) => onKnobs({ throttleKbps })}
          />
        </Field>

        <Field label="Cache-Control">
          <select
            className={styles.select}
            value={knobs.cacheControl}
            onChange={(e) => onKnobs({ cacheControl: e.target.value })}
          >
            {/*
              A two-second freshness window is the one that makes
              stale-while-revalidate demonstrable: long enough to be a real
              window, short enough that a reader can watch an entry go stale.
            */}
            <option value="max-age=2">max-age=2</option>
            <option value="max-age=5">max-age=5</option>
            <option value="max-age=60">max-age=60</option>
            <option value="max-age=3600">max-age=3600</option>
            <option value="no-store">no-store</option>
          </select>
        </Field>

        <label className={styles.toggle}>
          <input
            type="checkbox"
            className={styles.checkbox}
            checked={knobs.etag}
            onChange={(e) => onKnobs({ etag: e.target.checked })}
          />
          Send ETag (enables 304s)
        </label>

        <div className={styles.buttonRow}>
          <button
            type="button"
            className={styles.secondaryButton}
            onClick={() => onKnobs({ failNext: 2 })}
          >
            Fail the next 2
          </button>
          {knobs.failNext > 0 && (
            <span className={styles.muted}>{knobs.failNext} queued</span>
          )}
        </div>
      </Group>
    </div>
  );
}

function Group({
  id,
  title,
  subtitle,
  open,
  onToggle,
  children,
}: {
  id: GroupId;
  title: string;
  subtitle: string;
  open: boolean;
  onToggle(id: GroupId): void;
  children: React.ReactNode;
}) {
  return (
    <section className={styles.group} data-open={open}>
      <button
        type="button"
        className={styles.groupHeader}
        onClick={() => onToggle(id)}
        aria-expanded={open}
      >
        <span className={styles.groupTitle}>{title}</span>
        <span className={styles.groupSubtitle}>{subtitle}</span>
        <span className={styles.chevron} aria-hidden>
          {open ? "−" : "+"}
        </span>
      </button>
      {open && <div className={styles.groupBody}>{children}</div>}
    </section>
  );
}

/**
 * The theme's diamond-handled slider. The filled part of the track is a
 * hard-stop gradient rather than a native progress element, because WebKit has
 * no counterpart to Firefox's `::-moz-range-progress` — so the stop position
 * has to be handed to CSS as a percentage, which is what the style guide this
 * theme came from does too.
 */
function Slider({
  min,
  max,
  step,
  value,
  onChange,
}: {
  min: number;
  max: number;
  step?: number;
  value: number;
  onChange: (value: number) => void;
}) {
  const fill = max > min ? ((value - min) / (max - min)) * 100 : 0;
  return (
    <input
      type="range"
      className={styles.slider}
      min={min}
      max={max}
      step={step}
      value={value}
      style={{ "--pg-fill": `${fill.toFixed(2)}%` } as React.CSSProperties}
      onChange={(e) => onChange(Number(e.target.value))}
    />
  );
}

function Field({
  label,
  value,
  children,
}: {
  label: string;
  value?: string;
  children: React.ReactNode;
}) {
  return (
    <label className={styles.field}>
      <span className={styles.fieldLabel}>
        {label}
        {value && <span className={styles.fieldValue}>{value}</span>}
      </span>
      {children}
    </label>
  );
}
