/**
 * The headline stage: progressive playback over Range requests, with a buffer
 * bar showing what is cached.
 *
 * It is `useVideoStream` plus `CacheBufferBar`, both straight out of
 * media-cache/react - the hook drives MSE and the caching, the bar is pure
 * presentation fed from `mapBytesToTimeline`. The only local code is the
 * "load the file" step, because the simulated origin needs bytes to serve.
 */

import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import useBaseUrl from "@docusaurus/useBaseUrl";
import { CacheBufferBar, useVideoStream } from "media-cache/react";
import type { TimelineRange } from "media-cache/react";
import { mapBytesToTimeline } from "media-cache/video";

import type { PlaygroundOrigin } from "../origin";
import { VIDEO_URL } from "../origin";
import {
  DEMO_VIDEO_BYTES,
  DEMO_VIDEO_MIME,
  DEMO_VIDEO_PATH,
  DEMO_VIDEO_SECONDS,
  loadDemoVideo,
} from "../origin/assets";
import type { RequestConfig, VideoConfig } from "../state";
import { formatBytes } from "../state";
import type { PanelEvent, VideoHandle } from "../types";
import styles from "../playground.module.css";

/**
 * Streaming reports progress far faster than a log can usefully be read, so
 * `cacheProgress` gets one row per interval. Every other video event is rare
 * enough to pass straight through.
 */
const PROGRESS_EVERY_MS = 250;

interface Props {
  origin: PlaygroundOrigin;
  request: RequestConfig;
  video: VideoConfig;
  onStreamEvent(event: PanelEvent): void;
}

export const VideoStage = forwardRef<VideoHandle, Props>(function VideoStage(
  { origin, video: config, onStreamEvent },
  ref,
) {
  const assetUrl = useBaseUrl(DEMO_VIDEO_PATH);
  const videoElRef = useRef<HTMLVideoElement | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<TimelineRange[]>([]);
  const [cached, setCached] = useState({ bytes: 0, total: 0 });
  const [currentTimeSeconds, setCurrentTimeSeconds] = useState(0);
  const [durationSeconds, setDurationSeconds] = useState(0);

  const hasVideo = useSyncExternalStore(
    origin.subscribe,
    origin.hasVideo,
    origin.hasVideo,
  );

  const stream = useVideoStream(hasVideo ? VIDEO_URL : null, {
    mimeType: DEMO_VIDEO_MIME,
    // The Video controls, verbatim. `prefetchSeconds: 0` is sent as undefined
    // rather than 0 so the library takes its own path (a cheap head probe)
    // instead of being asked to warm nothing.
    prefetchSeconds: config.prefetchSeconds || undefined,
    fetchAheadSeconds: config.fetchAheadSeconds,
    downloadMode: config.downloadMode,
    // Opt in to progress, which is what the buffer bar is drawn from. Without
    // this the hook never subscribes, by design - see its comment on cost.
    onCacheProgress: (event) => {
      setCached({ bytes: event.cachedBytes, total: event.totalSize });
      const duration = videoElRef.current?.duration;
      const seconds = Number.isFinite(duration) ? (duration as number) : 0;
      if (seconds > 0) {
        setDurationSeconds(seconds);
        setTimeline(mapBytesToTimeline(event.ranges, event.totalSize, seconds));
      }
    },
  });

  // Feed the Events panel from the stream handle. These never reach
  // `cache.on()`, so this subscription is the only way the panel sees a video.
  const emitRef = useRef(onStreamEvent);
  emitRef.current = onStreamEvent;
  const handle = stream.handle;

  useEffect(() => {
    if (!handle) return;

    const emit = (type: string, detail?: string) =>
      emitRef.current({
        source: "video",
        type,
        cacheKey: VIDEO_URL,
        timestamp: Date.now(),
        detail,
      });

    let lastProgressAt = 0;
    const offs = [
      handle.on("phaseChange", (e) => emit("phaseChange", `${e.from} → ${e.to}`)),
      handle.on("seekStart", (e) => emit("seekStart", `${Math.round(e.timeMs)} ms`)),
      handle.on("seekComplete", (e) =>
        emit("seekComplete", `${Math.round(e.timeMs)} ms`),
      ),
      handle.on("prefetchReady", (e) =>
        emit("prefetchReady", `${formatBytes(e.cachedBytes)} of ${formatBytes(e.totalSize)}`),
      ),
      handle.on("complete", (e) => emit("complete", formatBytes(e.totalSize))),
      handle.on("error", (e) => emit("error", e.error?.message ?? "unknown")),
      handle.on("cacheProgress", (e) => {
        const now = Date.now();
        if (now - lastProgressAt < PROGRESS_EVERY_MS) return;
        lastProgressAt = now;
        emit(
          "cacheProgress",
          `${formatBytes(e.cachedBytes)} of ${formatBytes(e.totalSize)}`,
        );
      }),
    ];
    return () => offs.forEach((off) => off?.());
  }, [handle]);

  /**
   * The element is shared: the hook attaches MSE to it, and we keep our own
   * reference so the guided stories can press play and seek.
   */
  const attachRef = useCallback(
    (el: HTMLVideoElement | null) => {
      videoElRef.current = el;
      stream.videoRef(el);
    },
    [stream],
  );

  const load = useCallback(async () => {
    if (origin.hasVideo()) return;
    setLoading(true);
    setError(null);
    try {
      origin.setVideoBlob(await loadDemoVideo(assetUrl));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [assetUrl, origin]);

  useImperativeHandle(
    ref,
    (): VideoHandle => ({
      load,
      isLoaded: () => origin.hasVideo(),
      async play() {
        try {
          await videoElRef.current?.play();
        } catch (err) {
          // The element is shared with the hook's stall recovery, which nudges
          // a wedged playhead with pause() + play(). Landing while this play()
          // is still pending rejects it as an AbortError ("interrupted by a
          // call to pause()") even though the nudge's own play() carries on -
          // so a story must not treat it as a failed step.
          if ((err as { name?: string } | undefined)?.name !== "AbortError") throw err;
        }
      },
      pause() {
        videoElRef.current?.pause();
      },
      seekFraction(fraction) {
        const el = videoElRef.current;
        if (el && Number.isFinite(el.duration)) {
          el.currentTime = el.duration * fraction;
        }
      },
      cached() {
        return { bytes: cached.bytes, total: cached.total };
      },
      buffered() {
        const el = videoElRef.current;
        if (!el || !Number.isFinite(el.duration)) return { end: 0, duration: 0 };
        const ranges = el.buffered;
        return {
          end: ranges.length > 0 ? ranges.end(ranges.length - 1) : 0,
          duration: el.duration,
        };
      },
    }),
    [load, origin, cached],
  );

  return (
    <div className={styles.stageBody}>
      <div className={styles.videoFrame}>
        <video
          ref={attachRef}
          className={styles.video}
          controls
          playsInline
          preload="none"
          // The fixture's audio track is a 1 kHz test tone, which is not a
          // thing to play at someone reading documentation. `controls` is
          // still there if they want it.
          muted
          onTimeUpdate={(e) => setCurrentTimeSeconds(e.currentTarget.currentTime)}
          onLoadedMetadata={(e) => {
            const d = e.currentTarget.duration;
            if (Number.isFinite(d)) setDurationSeconds(d);
          }}
        />
        {!hasVideo && (
          <div className={styles.videoOverlay}>
            <button
              type="button"
              className={styles.primaryButton}
              onClick={() => void load()}
              disabled={loading}
            >
              {loading
                ? "Loading…"
                : `Load demo video (${DEMO_VIDEO_SECONDS}s, ${formatBytes(DEMO_VIDEO_BYTES)})`}
            </button>
            <p className={styles.overlayNote}>
              Fetched once from this site, then served to the cache by the
              simulated origin - every Range request after this is local.
            </p>
          </div>
        )}
      </div>

      <CacheBufferBar
        timeline={timeline}
        durationSeconds={durationSeconds}
        currentTimeSeconds={currentTimeSeconds}
        height={8}
        trackColor="var(--pg-track)"
        bufferedColor="var(--pg-accent)"
        className={styles.bufferBar}
      />

      <dl className={styles.stageStats}>
        <div>
          <dt>Phase</dt>
          <dd>{stream.phase}</dd>
        </div>
        <div>
          <dt>Cached</dt>
          <dd>
            {formatBytes(cached.bytes)}
            {cached.total > 0 && ` / ${formatBytes(cached.total)}`}
          </dd>
        </div>
        <div>
          <dt>Ranges</dt>
          <dd>{timeline.length}</dd>
        </div>
      </dl>

      {(error || stream.error) && (
        <p className={styles.error}>{error ?? stream.error?.message}</p>
      )}

      <p className={styles.stageHint}>
        Press play and watch the request log fill with 206s. Then press{" "}
        <strong>Warm replay</strong> above: the same playback, and the log stays
        empty. The <strong>Video</strong> controls decide how far ahead of the
        playhead those 206s run - and how much of this {DEMO_VIDEO_SECONDS}s
        file a seek finds already cached.
      </p>
    </div>
  );
});
