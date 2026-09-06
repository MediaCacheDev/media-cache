// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { createPlaybackController } from "../playback-controller.js";
import type { VideoSession } from "../mse-session.js";

/**
 * Stall recovery, which is the one part of the controller that acts on its own
 * rather than in response to a call. Left to itself it used to nudge a
 * playhead that could never move: five nudges, an error, a counter reset, five
 * more — forwarding an `onSeek` for the same timestamp each time, forever. The
 * playground surfaced it as an endless `seekStart`/`seekComplete` pair at
 * 9981 ms and a video that buffered a few frames short of its end for good.
 *
 * These tests drive the detector through a fake element, since the behaviour
 * under test is a timer loop reading `currentTime`/`buffered` — jsdom's
 * HTMLMediaElement has neither playback nor buffered ranges.
 */

interface FakeVideoOptions {
  duration: number;
  position: number;
  /** End of the single buffered range. Nothing is buffered past it. */
  bufferedEnd: number;
  /**
   * Whether writes to `currentTime` take effect. False models an element that
   * refuses to move — a seek past the buffered end, which is what makes a
   * stall unrecoverable and the nudges pointless.
   */
  seekable?: boolean;
  /**
   * Defaults to HAVE_ENOUGH_DATA. Lower it to model a pipeline that has
   * under-run while `buffered` still reports data ahead — which is what a
   * hole shorter than the range-coalescing fuzz looks like from the outside.
   */
  readyState?: number;
}

function createFakeVideo(options: FakeVideoOptions) {
  const { duration, bufferedEnd, seekable = true, readyState = 4 } = options;
  const listeners = new Map<string, Set<EventListener>>();
  let position = options.position;

  const video = {
    duration,
    paused: false,
    ended: false,
    seeking: false,
    readyState,
    error: null,
    get currentTime() {
      return position;
    },
    set currentTime(next: number) {
      if (seekable) position = next;
    },
    buffered: {
      length: 1,
      start: () => 0,
      end: () => bufferedEnd,
    },
    play: vi.fn(async () => {}),
    pause: vi.fn(() => {}),
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
  };

  return {
    el: video as unknown as HTMLVideoElement,
    dispatch(type: string) {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(new Event(type) as never);
    },
    setPosition(next: number) {
      position = next;
    },
  };
}

function createFakeSession() {
  return {
    onSeek: vi.fn(),
    onPlay: vi.fn(),
    onPause: vi.fn(),
  } as unknown as VideoSession & {
    onSeek: ReturnType<typeof vi.fn>;
  };
}

describe("playback controller — stall recovery", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not nudge a playhead parked at the end of the media", () => {
    // The reported shape: duration reads slightly past the last frame, so the
    // element never fires 'ended' and sits in 'waiting' at 9.981s.
    const { el, dispatch } = createFakeVideo({
      duration: 10,
      position: 9.981,
      bufferedEnd: 9.981,
      seekable: false,
    });
    const session = createFakeSession();
    const onError = vi.fn();
    const controller = createPlaybackController(el, { session, onError });

    dispatch("playing");
    vi.advanceTimersByTime(30_000);

    // Nothing past the end to fetch, so no seek should be forwarded at all.
    expect(session.onSeek).not.toHaveBeenCalled();
    // And no pause()/play() nudge, which is what interrupted an in-flight
    // play() elsewhere and rejected it as an AbortError.
    expect(el.pause).not.toHaveBeenCalled();
    // Reaching the end is not a fault worth reporting.
    expect(onError).not.toHaveBeenCalled();

    controller.destroy();
  });

  it("gives up for good on a stall it cannot recover, rather than looping", () => {
    const { el, dispatch } = createFakeVideo({
      duration: 10,
      position: 4,
      bufferedEnd: 4,
      seekable: false,
    });
    const session = createFakeSession();
    const onError = vi.fn();
    const controller = createPlaybackController(el, { session, onError });

    dispatch("playing");
    vi.advanceTimersByTime(30_000);

    const seeksAfterGivingUp = session.onSeek.mock.calls.length;
    // One per nudge attempt, and the attempts are capped.
    expect(seeksAfterGivingUp).toBeLessThanOrEqual(6);
    expect(seeksAfterGivingUp).toBeGreaterThan(0);
    expect(onError).toHaveBeenCalledTimes(1);

    // The point of the test: waiting longer adds nothing. Before, the counter
    // reset after the error and the whole cycle ran again.
    vi.advanceTimersByTime(120_000);
    expect(session.onSeek.mock.calls.length).toBe(seeksAfterGivingUp);
    expect(onError).toHaveBeenCalledTimes(1);

    controller.destroy();
  });

  it("still recovers a stall during startup, when duration is only a fragment long", () => {
    // MSE grows duration with appends, so a stream that has just begun reads a
    // fraction of a second long and its playhead is inevitably near that end.
    // Reading it as "finished" would strand startup.
    const { el, dispatch } = createFakeVideo({
      duration: 0.5,
      position: 0.1,
      bufferedEnd: 0.1,
      seekable: false,
    });
    const session = createFakeSession();
    const controller = createPlaybackController(el, { session });

    dispatch("playing");
    vi.advanceTimersByTime(5_000);

    expect(session.onSeek).toHaveBeenCalled();

    controller.destroy();
  });

  it("recovers a wedged playhead that still has data buffered ahead of it", () => {
    // Observed in the playground with a 2s fetch-ahead window: the playhead
    // stopped at 8.92s with the element reporting 0–10.98s buffered, one
    // contiguous range, no error and zero corrupted frames. Recovery was
    // vetoed on the margin alone — 2.06s ahead, therefore "not a data
    // problem" — and since a stalled playhead never spends that margin, the
    // veto held for good. A 1 ms nudge cleared it and playback ran to the end.
    //
    // readyState is the discriminator: the pipeline had under-run and said so.
    const { el, dispatch } = createFakeVideo({
      duration: 30,
      position: 8.92,
      bufferedEnd: 10.98,
      readyState: 2, // HAVE_CURRENT_DATA
      seekable: false,
    });
    const session = createFakeSession();
    const controller = createPlaybackController(el, { session });

    dispatch("playing");
    vi.advanceTimersByTime(3_000);

    expect(session.onSeek).toHaveBeenCalled();
    // The first attempt is the pause()/play() nudge, which is what actually
    // cleared it.
    expect(el.pause).toHaveBeenCalled();

    controller.destroy();
  });

  it("leaves a video the browser is merely holding back alone", () => {
    // The case the veto exists for: Chrome stops advancing an occluded or
    // background video while keeping readyState at HAVE_ENOUGH_DATA. Nudging
    // there fights the browser and produces nothing but noise.
    const { el, dispatch } = createFakeVideo({
      duration: 30,
      position: 8.92,
      bufferedEnd: 10.98,
      readyState: 4, // HAVE_ENOUGH_DATA
      seekable: false,
    });
    const session = createFakeSession();
    const onError = vi.fn();
    const controller = createPlaybackController(el, { session, onError });

    dispatch("playing");
    vi.advanceTimersByTime(30_000);

    expect(session.onSeek).not.toHaveBeenCalled();
    expect(el.pause).not.toHaveBeenCalled();
    expect(onError).not.toHaveBeenCalled();

    controller.destroy();
  });

  it("re-arms once the playhead moves again", () => {
    const { el, dispatch, setPosition } = createFakeVideo({
      duration: 60,
      position: 4,
      bufferedEnd: 4,
      seekable: false,
    });
    const session = createFakeSession();
    const controller = createPlaybackController(el, { session });

    dispatch("playing");
    vi.advanceTimersByTime(30_000);
    const seeksAtFirstStall = session.onSeek.mock.calls.length;
    expect(seeksAtFirstStall).toBeGreaterThan(0);

    // Data landed and playback moved on, then wedged somewhere else. Giving up
    // is per-position, so the detector has to work here.
    setPosition(20);
    vi.advanceTimersByTime(30_000);

    expect(session.onSeek.mock.calls.length).toBeGreaterThan(seeksAtFirstStall);

    controller.destroy();
  });
});
