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

/** What a story can do to the `<video>`, which no amount of state can express. */
export interface VideoHandle {
  load(): Promise<void>;
  play(): Promise<void>;
  pause(): void;
  seekFraction(fraction: number): void;
  isLoaded(): boolean;
}

export interface PlaygroundActions {
  setStage(stage: StageId): void;
  setRequest(next: Partial<RequestConfig>): void;
  setKnobs(next: Partial<OriginKnobs>): void;
  setDraft(next: Partial<BuildConfig>): void;
  applyConfig(): void;
  clearData(): Promise<void>;
  clearLog(): void;
  clearEvents(): void;
  bumpJsonVersion(): number;
  video(): VideoHandle | null;
}
