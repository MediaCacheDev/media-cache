/**
 * The playground root: one live cache, one simulated origin, and the panels
 * that show what happened between them.
 *
 * Layout follows the design doc - a stage that swaps, controls that persist,
 * and four instruments that always reflect whatever the stage just did. The
 * breakpoint is the Configurator's `NARROW_MAX`, which is where Docusaurus
 * folds its sidebar away and this gets the full page.
 *
 * Nothing here reimplements the library. The cache is a plain
 * `MediaCache`, the stages are `media-cache/react` components, and the
 * numbers come from `useCacheState()`. That is deliberate: a reader can open
 * this file and it is the same code they would write.
 */

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { MediaCache, MemoryStorageAdapter } from "media-cache";
import type { CacheEvent, StorageAdapter } from "media-cache";
import {
  CacheApiStorageAdapter,
  IndexedDBStorageAdapter,
  OPFSStorageAdapter,
} from "media-cache/web";
import { CacheProvider } from "media-cache/react";
import Link from "@docusaurus/Link";

import { createPlaygroundOrigin, VIDEO_URL } from "./origin";
import type { PlaygroundOrigin } from "./origin";
import { DEMO_VIDEO_MIME, DEMO_VIDEO_SECONDS } from "./origin/assets";
import {
  DEFAULT_BUILD,
  DEFAULT_REQUEST,
  DEFAULT_VIDEO,
  EVENT_TYPES,
  type BuildConfig,
  type RequestConfig,
  type StageId,
  type StorageId,
  type VideoConfig,
} from "./state";
import { Hud } from "./panels/Hud";
import { Instruments } from "./panels/Instruments";
import { Controls } from "./controls/Controls";
import { VideoStage } from "./stages/VideoStage";
import { ImagesStage } from "./stages/ImagesStage";
import { DataStage } from "./stages/DataStage";
import { EvictionStage } from "./stages/EvictionStage";
import { Stories } from "./Stories";
import { STAGES, stagePath } from "./routes";
import type { PanelEvent, PlaygroundActions, VideoHandle } from "./types";
import styles from "./playground.module.css";

/** Matches the Configurator, and therefore Docusaurus's sidebar breakpoint. */
const NARROW_MAX = 996;

const MAX_EVENTS = 200;

function createStorage(id: StorageId): StorageAdapter {
  const name = "media-cache-playground";
  switch (id) {
    case "idb":
      return new IndexedDBStorageAdapter({ dbName: name });
    case "opfs":
      return new OPFSStorageAdapter({ directoryName: name });
    case "memory":
      return new MemoryStorageAdapter();
    case "cacheapi":
    default:
      return new CacheApiStorageAdapter({ cacheName: name });
  }
}

function createCache(config: BuildConfig, origin: PlaygroundOrigin): MediaCache {
  return new MediaCache({
    name: "playground",
    request: origin.fetcher,
    storage: createStorage(config.storage),
    maxSizeBytes: config.maxSizeMB * 1024 * 1024,
    evictionPolicy: config.evictionPolicy,
    maxConcurrentDownloads: config.maxConcurrentDownloads,
    // Object-only, with no boolean shorthand, exactly as the library takes it:
    // `{ enabled: true }` is the whole opt-in because every other field
    // already has a recommended per-status default.
    negativeCache: {
      enabled: config.negativeCache,
      consult: config.negativeCacheConsult,
    },
    // The docs site is not the place to print a cache's internal log to a
    // reader's console.
    logLevel: "error",
  });
}

export default function Workbench({
  stage,
  onStage,
}: {
  stage: StageId;
  onStage(stage: StageId): void;
}) {
  // One origin for the life of the page: rebuilding the cache must not wipe
  // the request log, or "Apply keeps your data" would be unprovable.
  const [origin] = useState(createPlaygroundOrigin);

  const [applied, setApplied] = useState<BuildConfig>(DEFAULT_BUILD);
  const [draft, setDraft] = useState<BuildConfig>(DEFAULT_BUILD);
  const [generation, setGeneration] = useState(0);
  const [request, setRequest] = useState<RequestConfig>(DEFAULT_REQUEST);
  const [video, setVideo] = useState<VideoConfig>(DEFAULT_VIDEO);
  const [prefetching, setPrefetching] = useState(false);
  /** Reopens the stream session without rebuilding the cache. */
  const [videoEpoch, setVideoEpoch] = useState(0);
  const [events, setEvents] = useState<PanelEvent[]>([]);
  const [narrow, setNarrow] = useState(false);
  // Two "press the button again" counters, held here rather than in the stages
  // so the guided stories can drive the same affordances the reader can.
  const [galleryPass, setGalleryPass] = useState(0);
  const [fetchNonce, setFetchNonce] = useState(0);
  const [brokenNonce, setBrokenNonce] = useState(0);

  const cache = useMemo(
    () => createCache(applied, origin),
    // `generation` is the Apply/Clear counter: same config, new instance.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [applied, generation, origin],
  );

  useEffect(() => {
    return () => {
      void cache.destroy();
    };
  }, [cache]);

  useEffect(() => {
    const mq = window.matchMedia(`(max-width: ${NARROW_MAX}px)`);
    const apply = () => setNarrow(mq.matches);
    apply();
    mq.addEventListener("change", apply);
    return () => mq.removeEventListener("change", apply);
  }, []);

  const pushEvent = useCallback((event: PanelEvent) => {
    setEvents((prev) =>
      prev.length < MAX_EVENTS
        ? [...prev, event]
        : [...prev.slice(prev.length - MAX_EVENTS + 1), event],
    );
  }, []);

  // Every event type, capped, with the chatty one throttled at the
  // subscription rather than filtered after the fact - `downloadProgress` on an
  // unthrottled fetch can fire faster than React can render. Video events do
  // not come through here at all; VideoStage feeds those in via `pushEvent`.
  useEffect(() => {
    setEvents([]);
    const unsubscribes = EVENT_TYPES.map((type) =>
      cache.on(
        type,
        (event: CacheEvent) =>
          pushEvent({
            source: "cache",
            type: event.type,
            cacheKey: event.cacheKey,
            timestamp: event.timestamp,
          }),
        // Both of these fire in exactly the pathology they exist for - a
        // broken asset re-requested on every render - so they are throttled
        // at the subscription rather than filtered after the fact.
        type === "downloadProgress" || type === "fetchSuppressed"
          ? { everyMs: 150 }
          : undefined,
      ),
    );
    return () => unsubscribes.forEach((off) => off());
  }, [cache, pushEvent]);

  const log = useSyncExternalStore(origin.subscribe, origin.getLog, origin.getLog);
  const knobs = useSyncExternalStore(
    origin.subscribe,
    origin.getKnobs,
    origin.getKnobs,
  );

  const videoRef = useRef<VideoHandle | null>(null);

  const dirty = useMemo(
    () => JSON.stringify(draft) !== JSON.stringify(applied),
    [draft, applied],
  );

  /**
   * The draft is mirrored in a ref because a story edits it and applies it in
   * the same tick - `setDraft(...)` then `applyConfig()` - and at that point
   * no render has happened, so `draft` still holds the old value. Reading the
   * state there applied the *previous* draft and silently dropped the edit.
   * Every write goes through `updateDraft` so the two never diverge.
   */
  const draftRef = useRef(draft);
  const updateDraft = useCallback((next: Partial<BuildConfig>) => {
    draftRef.current = { ...draftRef.current, ...next };
    setDraft(draftRef.current);
  }, []);

  /** Rebuild over the same storage: new instance, every byte still there. */
  const applyConfig = useCallback(() => {
    setApplied(draftRef.current);
    setGeneration((n) => n + 1);
  }, []);

  /** Drop the entries but keep the configuration - the other half of §5. */
  const clearData = useCallback(async () => {
    await cache.clear();
    setGeneration((n) => n + 1);
  }, [cache]);

  /**
   * Warm the whole file with no player involved: `prefetchStream` is
   * `stream()` without `attach()`, so this is the same verb the stage uses,
   * minus the video element.
   *
   * Asked for in seconds rather than the byte count we happen to know, because
   * the library clamps a seconds request to the file's real length - so "the
   * whole thing" cannot overshoot into a 416, and the request reads in the same
   * units as the controls beside the button.
   */
  const prefetchVideo = useCallback(async () => {
    setPrefetching(true);
    try {
      // The simulated origin has nothing to serve until the bytes are in it.
      await videoRef.current?.load();
      await cache.prefetchStream(VIDEO_URL, {
        mimeType: DEMO_VIDEO_MIME,
        prefetchSeconds: DEMO_VIDEO_SECONDS,
      });
      // Then reopen the stage's session, because the bar is drawn from the
      // session's own `cacheProgress` and this warmed a different one: the
      // stage would sit showing whatever it last fetched itself while the
      // whole file was in fact cached. A new session reads the ranges out of
      // storage, which is exactly what one does on a returning visit.
      setVideoEpoch((n) => n + 1);
    } finally {
      setPrefetching(false);
    }
  }, [cache]);

  const actions: PlaygroundActions = useMemo(
    () => ({
      setStage: onStage,
      setRequest: (next) => setRequest((prev) => ({ ...prev, ...next })),
      setKnobs: origin.setKnobs,
      knobs: origin.getKnobs,
      setDraft: updateDraft,
      applyConfig,
      clearData,
      clearLog: origin.clearLog,
      clearEvents: () => setEvents([]),
      bumpJsonVersion: origin.bumpJsonVersion,
      video: () => videoRef.current,
      reloadGallery: () => setGalleryPass((n) => n + 1),
      fetchJson: () => setFetchNonce((n) => n + 1),
      fetchBroken: (times) => setBrokenNonce((n) => n + times),
      clearFailures: () => cache.clearFailures(),
    }),
    [applyConfig, cache, clearData, onStage, origin, updateDraft],
  );

  // A simulation of its own: the live cache's controls and instruments say
  // nothing about it, so the eviction demo takes the full width instead.
  const standalone = stage === "eviction";

  return (
    <CacheProvider value={cache}>
      <div className={styles.root} data-narrow={narrow}>
        <header className={styles.intro}>
          <h1 className={styles.title}>Playground</h1>
          <p className={styles.lede}>
            A real <code>MediaCache</code> against a simulated origin, both
            running in this tab. Nothing is downloaded from a server -{" "}
            <strong>the point is the requests that don't happen</strong>, so
            watch the request log while you press things.
          </p>
        </header>

        <Stories actions={actions} stage={stage} />

        {/*
          Above the workbench rather than under the stage, because on a phone
          this is the one thing that must never scroll away: you change a
          control and the numbers it moved are still on screen. A whole sticky
          stage would eat the viewport; one sticky line costs 40px.
        */}
        <Hud log={log} />

        <div className={styles.workbench} data-standalone={standalone}>
          <div className={styles.stageColumn}>
            <nav className={styles.stageTabs} aria-label="Scenario">
              {STAGES.map((entry) => (
                <Link
                  key={entry.id}
                  to={stagePath(entry.id)}
                  className={styles.stageTab}
                  data-active={stage === entry.id}
                  aria-current={stage === entry.id ? "page" : undefined}
                >
                  {entry.label}
                </Link>
              ))}
            </nav>

            {standalone && <EvictionStage />}

            {/*
              Keyed on the cache instance. The streaming hook only re-runs when
              its URL changes, so after an Apply or a Clear it would happily go
              on talking to the cache we just destroyed. Remounting is both the
              honest thing and the demonstration - the gallery repopulating from
              a rebuilt cache is the point of Apply.
            */}
            {!standalone && (
              <div className={styles.stage} key={generation}>
                {stage === "video" && (
                  /*
                    Keyed on the streaming options as well as the cache. They are
                    read once when `cache.stream()` opens a session and the feed
                    loop closes over them, so a live session cannot be re-steered
                    - remounting is what makes the controls mean anything. The
                    bytes already cached are untouched, so the buffer bar refills
                    from storage immediately, which is its own demonstration.
                  */
                  <VideoStage
                    key={`${videoEpoch}:${video.prefetchSeconds}:${video.fetchAheadSeconds}:${video.downloadMode}`}
                    origin={origin}
                    request={request}
                    video={video}
                    ref={videoRef}
                    onStreamEvent={pushEvent}
                  />
                )}
                {stage === "images" && (
                  <ImagesStage
                    request={request}
                    pass={galleryPass}
                    onReload={() => setGalleryPass((n) => n + 1)}
                  />
                )}
                {stage === "data" && (
                  <DataStage
                    origin={origin}
                    request={request}
                    fetchNonce={fetchNonce}
                    brokenNonce={brokenNonce}
                    negativeCacheOn={applied.negativeCache}
                  />
                )}
              </div>
            )}
          </div>

          {!standalone && (
            <div className={styles.controlColumn}>
              <Controls
                draft={draft}
                applied={applied}
                dirty={dirty}
                request={request}
                video={video}
                showVideo={stage === "video"}
                prefetching={prefetching}
                knobs={knobs}
                onDraft={updateDraft}
                onRequest={(next) => setRequest((prev) => ({ ...prev, ...next }))}
                onVideo={(next) => setVideo((prev) => ({ ...prev, ...next }))}
                onPrefetchVideo={() => void prefetchVideo()}
                onKnobs={origin.setKnobs}
                onApply={applyConfig}
                onClear={() => void clearData()}
              />
            </div>
          )}
        </div>

        {!standalone && (
          <Instruments
            log={log}
            events={events}
            onClearLog={origin.clearLog}
            onClearEvents={() => setEvents([])}
            storageLabel={applied.storage}
          />
        )}
      </div>
    </CacheProvider>
  );
}
