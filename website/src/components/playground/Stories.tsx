/**
 * One-click scripts that set the controls, drive the stage, and end with a
 * claim tied to the panel that just proved it.
 *
 * This is what makes the page a teaching tool rather than a toy, and on a phone
 * it is how anyone will actually use it: pressing "Warm replay" is a reasonable
 * thing to do on a train, and setting thirty inputs is not.
 *
 * A story does only things a reader could do by hand — that constraint is what
 * keeps them honest.
 */

import React, { useCallback, useState } from "react";

import type { PlaygroundActions } from "./types";
import type { StageId } from "./state";
import styles from "./playground.module.css";

interface Story {
  id: string;
  label: string;
  stage: StageId;
  /** Shown when the script finishes, pointing at what to look at. */
  claim: string;
  run(actions: PlaygroundActions): Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Give the stage a moment to mount after a tab switch before driving it. */
const settle = () => wait(350);

const STORIES: Story[] = [
  {
    id: "cold",
    label: "Cold play",
    stage: "video",
    claim:
      "Those are Range requests, one per chunk the player needed — not the whole file.",
    async run(actions) {
      actions.setStage("video");
      await settle();
      await actions.clearData();
      actions.clearLog();
      await settle();
      const video = actions.video();
      await video?.load();
      await settle();
      await video?.play();
      await wait(3000);
      video?.pause();
    },
  },
  {
    id: "warm",
    label: "Warm replay",
    stage: "video",
    claim: "Same playback, and the request log stayed empty. That is the whole pitch.",
    async run(actions) {
      actions.setStage("video");
      await settle();
      const video = actions.video();
      await video?.load();
      await settle();
      // Fill the cache first, quietly, so the replay is the part being watched.
      await video?.play();
      await wait(4000);
      video?.pause();
      video?.seekFraction(0);
      actions.clearLog();
      await wait(200);
      await video?.play();
      await wait(3000);
      video?.pause();
    },
  },
  {
    id: "seek",
    label: "Seek ahead",
    stage: "video",
    claim:
      "The fetch position jumped with the playhead — it fetched around 60%, not everything up to it.",
    async run(actions) {
      actions.setStage("video");
      await settle();
      const video = actions.video();
      await video?.load();
      await settle();
      await video?.play();
      await wait(1200);
      actions.clearLog();
      video?.seekFraction(0.6);
      await wait(2500);
      video?.pause();
    },
  },
  {
    id: "offline",
    label: "Go offline",
    stage: "video",
    claim:
      "The origin is switched off and it still plays. Turn it back on in the Origin controls.",
    async run(actions) {
      actions.setStage("video");
      await settle();
      const video = actions.video();
      await video?.load();
      await settle();
      await video?.play();
      await wait(4000);
      video?.pause();
      video?.seekFraction(0);
      actions.setKnobs({ offline: true });
      actions.clearLog();
      await wait(200);
      await video?.play();
      await wait(2500);
      video?.pause();
    },
  },
  {
    id: "swr",
    label: "Stale-while-revalidate",
    stage: "data",
    claim:
      "The old body rendered instantly, then swapped to the new one — and Events shows entryRevalidated.",
    async run(actions) {
      actions.setStage("data");
      actions.setRequest({ strategy: "stale-while-revalidate" });
      await settle();
      actions.bumpJsonVersion();
      actions.clearLog();
      await wait(1500);
    },
  },
  {
    id: "gallery",
    label: "Second load is free",
    stage: "images",
    claim: "Six images, then six cache hits and no requests at all.",
    async run(actions) {
      actions.setStage("images");
      actions.setRequest({ strategy: "cache-first" });
      await settle();
      await wait(1200);
      actions.clearLog();
      await wait(1200);
    },
  },
];

export function Stories({
  actions,
  stage,
}: {
  actions: PlaygroundActions;
  stage: StageId;
}) {
  const [running, setRunning] = useState<string | null>(null);
  const [claim, setClaim] = useState<string | null>(null);

  const play = useCallback(
    async (story: Story) => {
      if (running) return;
      setRunning(story.id);
      setClaim(null);
      try {
        await story.run(actions);
        setClaim(story.claim);
      } finally {
        setRunning(null);
      }
    },
    [actions, running],
  );

  return (
    <section className={styles.stories}>
      <div className={styles.storyRow}>
        <span className={styles.storyLabel}>Try:</span>
        {STORIES.map((story) => (
          <button
            key={story.id}
            type="button"
            className={styles.storyButton}
            data-current={story.stage === stage}
            disabled={running !== null}
            onClick={() => void play(story)}
          >
            {running === story.id ? `${story.label}…` : story.label}
          </button>
        ))}
      </div>
      {claim && <p className={styles.claim}>{claim}</p>}
    </section>
  );
}
