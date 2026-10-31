/**
 * The seam between the guided stories and the workbench.
 *
 * Stories drive the same things a reader would click, so they need a handle on
 * the controls and on the video element. Keeping that as one explicit interface
 * means a story is a short script rather than a component with its own copy of
 * the state.
 */

import type { OriginKnobs } from "./origin";
import type { BuildConfig, RequestConfig, StageId } from "./state";

/**
 * One row in the Events panel.
 *
 * Two vocabularies land here. Cache events (`cacheHit`, `downloadStarted`, …)
 * come off `cache.on()`. Video events (`phaseChange`, `seekComplete`, …) come
 * off the `StreamHandle` instead, because streaming has its own event set and
 * never touches the cache emitter - subscribe to only the first and the panel
 * sits empty through an entire video, which is how this was found.
 */
export interface PanelEvent {
  source: "cache" | "video";
  type: string;
  cacheKey: string;
  timestamp: number;
  detail?: string;
}

/** What a story can do to the `<video>`, which no amount of state can express. */
export interface VideoHandle {
  load(): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  seekFraction(fraction: number): void;
  isLoaded(): boolean;
  /**
   * Seconds buffered from the start, and the media's length. Stories that need
   * a warm cache wait on this rather than on a guessed duration - the wait
   * depends on the bandwidth the reader has dialled in.
   */
  buffered(): { end: number; duration: number };
  /**
   * Bytes held in the cache for the video, and its total size.
   *
   * Distinct from {@link buffered}, and the distinction matters to any story
   * that then cuts the origin off: the element reports its decode buffer full
   * a little before the last bytes are cached, since the tail of the file is
   * not all media. Waiting on the element let "Go offline" pull the plug with
   * a slice of the file still outstanding, and the replay then stopped short
   * of the end with no way to fetch the rest.
   */
  cached(): { bytes: number; total: number };
}

export interface PlaygroundActions {
  setStage(stage: StageId): void;
  setRequest(next: Partial<RequestConfig>): void;
  setKnobs(next: Partial<OriginKnobs>): void;
  knobs(): OriginKnobs;
  setDraft(next: Partial<BuildConfig>): void;
  applyConfig(): void;
  clearData(): Promise<void>;
  clearLog(): void;
  clearEvents(): void;
  bumpJsonVersion(): number;
  video(): VideoHandle | null;
  /** Remount the gallery tiles - the same URLs, requested again. */
  reloadGallery(): void;
  /** Re-issue the JSON request. Same URL, so the same cache key. */
  fetchJson(): void;
  /**
   * Request the breakable asset `times` more times, in series.
   *
   * A count rather than one call per press because the whole point is what
   * happens on the *repeat*: one request tells you nothing about whether the
   * next one will reach the origin.
   */
  fetchBroken(times: number): void;
  /** Forget every remembered failure - what a "try again" button does. */
  clearFailures(): Promise<number>;
}
