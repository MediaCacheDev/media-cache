/**
 * One-click scripts that set the controls, drive the stage, and end with a
 * claim tied to the panel that just proved it.
 *
 * This is what makes the page a teaching tool rather than a toy, and on a phone
 * it is how anyone will actually use it: pressing "Warm replay" is a reasonable
 * thing to do on a train, and setting thirty inputs is not.
 *
 * A story does only things a reader could do by hand - that constraint is what
 * keeps them honest.
 *
 * Two rules learned the hard way. A story **narrates** each step, because a
 * video that rewinds itself with no explanation looks broken rather than
 * deliberate. And a story **never ends paused**: a frozen frame is
 * indistinguishable from a stall, and the first thing anyone asked about this
 * page was why the video kept freezing two seconds in. It was this script
 * calling `pause()`.
 */

import React, { useCallback, useState } from "react";

import { DEMO_VIDEO_BYTES, DEMO_VIDEO_SECONDS } from "./origin/assets";
import type { PlaygroundActions, VideoHandle } from "./types";
import type { StageId } from "./state";
import styles from "./playground.module.css";

/** Narrates the step currently running, so nothing looks like a malfunction. */
type Say = (step: string) => void;

interface Story {
  id: string;
  label: string;
  stage: StageId;
  /** Shown when the script finishes, pointing at what to look at. */
  claim: string;
  run(actions: PlaygroundActions, say: Say): Promise<void>;
}

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Give the stage a moment to mount after a tab switch before driving it. */
const settle = () => wait(350);

/**
 * Wait for the whole video to be cached. Polling the buffer beats a fixed
 * sleep because how long it takes depends on the bandwidth the reader has
 * dialled in on the Origin controls.
 */
async function waitForFullBuffer(video: VideoHandle | null, timeoutMs = 20000) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    // The cache, not the element's decode buffer. The element reports itself
    // buffered to the end while the last of the file is still outstanding -
    // the tail is not all media - and a story that goes on to cut the origin
    // off then strands the bytes it never fetched.
    const { bytes, total } = video?.cached() ?? { bytes: 0, total: 0 };
    if (total > 0 && bytes >= total) return;
    await wait(250);
  }
}

/**
 * Slow the origin to about three times the video's own bitrate. Unthrottled,
 * the whole file arrives within a second or two of pressing play and there is
 * nothing to watch - the buffer bar is simply full. At three times the encode
 * it fills visibly ahead of the playhead, which is what fetch-ahead actually
 * looks like. Worked out from the file, in the throttle's 1024-bit kilobits,
 * so a re-encode cannot leave the stories starving or flooding it.
 */
const STREAMING_KBPS =
  Math.round((3 * DEMO_VIDEO_BYTES * 8) / 1024 / DEMO_VIDEO_SECONDS / 100) * 100;

/**
 * Every story sets the origin conditions it depends on, rather than inheriting
 * whatever the last one left behind. Freshness in particular: a story that
 * needs a warm cache and one that needs a stale entry want opposite things,
 * and the difference between them is the whole of `stale-while-revalidate`.
 */
const CACHED_LONG = "max-age=3600";
const CACHED_BRIEFLY = "max-age=2";

const STORIES: Story[] = [
  {
    id: "cold",
    label: "Cold play",
    stage: "video",
    claim:
      "Every line in the log is a Range request for a slice of the file, issued as the player needed it - and the buffer bar shows exactly what arrived.",
    async run(actions, say) {
      actions.setStage("video");
      await settle();
      actions.setKnobs({
        offline: false,
        throttleKbps: STREAMING_KBPS,
        cacheControl: CACHED_LONG,
      });
      say("Emptying the cache…");
      await actions.clearData();
      actions.clearLog();
      await settle();
      const video = actions.video();
      say("Loading the file into the simulated origin…");
      await video?.load();
      await settle();
      actions.clearLog();
      say(
        `Playing from cold at ${STREAMING_KBPS} kbps - it takes a moment to start, then the buffer bar runs ahead of the playhead.`,
      );
      await video?.play();
      await wait(4000);
      // Left playing on purpose. Stopping here would freeze the picture, and a
      // frozen picture is what a broken player looks like.
    },
  },
  {
    id: "warm",
    label: "Warm replay",
    stage: "video",
    claim:
      "Same playback, at the same throttled bandwidth, and the request log stayed empty. That is the whole pitch.",
    async run(actions, say) {
      actions.setStage("video");
      await settle();
      actions.setKnobs({
        offline: false,
        throttleKbps: STREAMING_KBPS,
        cacheControl: CACHED_LONG,
      });
      const video = actions.video();
      say("Loading the file into the simulated origin…");
      await video?.load();
      await settle();

      say("First, filling the cache - this part is the setup, not the point.");
      await video?.play();
      await waitForFullBuffer(video);

      say("Rewinding, and clearing the log so nothing from the warm-up counts.");
      video?.pause();
      video?.seekFraction(0);
      actions.clearLog();
      await wait(400);

      say("Replaying, entirely from cache.");
      await video?.play();
      await wait(4000);
    },
  },
  {
    id: "seek",
    label: "Seek ahead",
    stage: "video",
    claim:
      "The fetch position jumped with the playhead - it went after the bytes around 60%, not everything leading up to them.",
    async run(actions, say) {
      actions.setStage("video");
      await settle();
      actions.setKnobs({
        offline: false,
        throttleKbps: STREAMING_KBPS,
        cacheControl: CACHED_LONG,
      });
      say("Emptying the cache, so there is nothing to seek into…");
      await actions.clearData();
      await settle();
      const video = actions.video();
      await video?.load();
      await settle();

      say("Playing from the start…");
      actions.clearLog();
      await video?.play();
      await wait(1500);

      say("Jumping to 60% - watch where the next requests land.");
      actions.clearLog();
      video?.seekFraction(0.6);
      await wait(3000);
    },
  },
  {
    id: "offline",
    label: "Go offline",
    stage: "video",
    claim:
      "The origin is switched off and it still plays. The Origin controls will switch it back on.",
    async run(actions, say) {
      actions.setStage("video");
      await settle();
      actions.setKnobs({
        offline: false,
        throttleKbps: 0,
        cacheControl: CACHED_LONG,
      });
      const video = actions.video();
      say("Loading the file into the simulated origin…");
      await video?.load();
      await settle();

      say("Caching the whole video first…");
      await video?.play();
      await waitForFullBuffer(video);

      say("Pulling the plug on the origin.");
      video?.pause();
      video?.seekFraction(0);
      actions.setKnobs({ offline: true });
      actions.clearLog();
      await wait(400);

      say("Playing with nothing to play from but the cache.");
      await video?.play();
      await wait(3500);
    },
  },
  {
    id: "swr",
    label: "Stale-while-revalidate",
    stage: "data",
    claim:
      "The stale copy rendered instantly - that is the first badge - and the version swapped underneath you a moment later, off the back of one background request.",
    async run(actions, say) {
      actions.setStage("data");
      actions.setRequest({ strategy: "stale-while-revalidate" });
      // A short freshness window is the whole setup. Left at the default
      // minute, the entry would not go stale within the story, so there is correctly nothing to
      // revalidate and the story would prove the opposite of its point.
      // It goes back afterwards: left at two seconds, every reload on every
      // other stage revalidates, and a gallery that keeps hitting the origin
      // looks broken.
      const { cacheControl } = actions.knobs();
      actions.setKnobs({
        offline: false,
        throttleKbps: 0,
        cacheControl: CACHED_BRIEFLY,
      });
      try {
        await settle();

        say("Fetching once, to put a copy in the cache…");
        actions.fetchJson();
        await wait(1400);

        say("Changing the payload at the origin. The URL does not change.");
        actions.bumpJsonVersion();
        actions.clearLog();

        say("Waiting for the two-second freshness window to lapse…");
        await wait(2400);

        say("Fetching again - watch the version number.");
        actions.fetchJson();
        await wait(2500);
      } finally {
        actions.setKnobs({ cacheControl });
      }
    },
  },
  {
    id: "negative",
    label: "Broken asset, remembered",
    stage: "data",
    claim:
      "Ten requests for a file the origin already said does not exist, and only one of them reached it. The other nine were answered from the failure record - no request left the tab, which is why the server log has nothing to show for them.",
    async run(actions, say) {
      actions.setStage("data");
      actions.setKnobs({
        offline: false,
        throttleKbps: 0,
        brokenStatus: 404,
        cacheControl: CACHED_LONG,
      });
      await settle();

      // Both halves of the story run against a cache with the feature on: the
      // contrast is not off-vs-on, it is what the *repeat* costs. Turning it
      // off midway would need a rebuild, and a rebuild in the middle of a
      // story reads as the page resetting itself.
      say("Switching negative caching on - it ships off, so this is the opt-in…");
      actions.setDraft({ negativeCache: true, negativeCacheConsult: true });
      actions.applyConfig();
      await settle();

      say("Forgetting anything remembered from an earlier run…");
      await actions.clearFailures();
      actions.clearLog();
      actions.clearEvents();
      await wait(400);

      say("Requesting a 404 five times. Watch the server request log.");
      actions.fetchBroken(5);
      await wait(2500);

      say("And five more, a moment later - the window has not lapsed.");
      actions.fetchBroken(5);
      await wait(2500);
    },
  },
  {
    id: "gallery",
    label: "Second load is free",
    stage: "images",
    claim: "The same six images, and the second time round the log stayed empty.",
    async run(actions, say) {
      actions.setStage("images");
      actions.setRequest({ strategy: "cache-first" });
      actions.setKnobs({
        offline: false,
        throttleKbps: 0,
        cacheControl: CACHED_LONG,
      });
      await settle();

      say("Emptying the cache…");
      await actions.clearData();
      await settle();

      say("Loading six images cold - six requests.");
      actions.clearLog();
      actions.reloadGallery();
      await wait(2500);

      say("Loading exactly the same six again.");
      actions.clearLog();
      actions.reloadGallery();
      await wait(2000);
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
  const [step, setStep] = useState<string | null>(null);
  const [claim, setClaim] = useState<string | null>(null);

  const play = useCallback(
    async (story: Story) => {
      if (running) return;
      setRunning(story.id);
      setClaim(null);
      setStep(null);
      try {
        await story.run(actions, setStep);
        setClaim(story.claim);
      } finally {
        setRunning(null);
        setStep(null);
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
      {step && (
        <p className={styles.step} aria-live="polite">
          {step}
        </p>
      )}
      {claim && <p className={styles.claim}>{claim}</p>}
    </section>
  );
}
