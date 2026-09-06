import { describe, it, expect } from "vitest";
import { MIN_FETCH_BYTES, resolveWindowEnd, shouldRefillNow } from "../mse-session.js";

/**
 * The two decisions the progressive cache loop makes each tick: how far ahead
 * to fetch, and whether it is worth fetching yet. Both were reported from the
 * docs playground on a 30s / 720 KB file at 196 kbps — a low enough bitrate to
 * make the arithmetic visible.
 *
 * They are tested through the exported helpers rather than the loop because
 * the loop needs an attached element, a parsed sample table and a moving
 * playhead to reach them, and none of that is what is under test.
 */

/** The playground fixture, which is where the numbers below come from. */
const TOTAL = 736_733;
/** 2s of it, the setting that wedged: 736733 * 2/30. */
const WINDOW_2S = 49_115;
/** 10s of it — the library default. */
const WINDOW_10S = 245_577;

describe("resolveWindowEnd", () => {
  it("reaches one fetch-ahead window past the playhead", () => {
    expect(resolveWindowEnd(100_000, WINDOW_10S, TOTAL, null)).toBe(345_577);
  });

  it("clamps to the end of the file", () => {
    expect(resolveWindowEnd(TOTAL - 1_000, WINDOW_10S, TOTAL, null)).toBe(TOTAL);
  });

  it("covers a fragment that begins inside the window but ends past it", () => {
    // The deadlock: the feeder needs every byte of [45_000, 70_000) before it
    // can append, the window stops at 49_115, so the fragment is never
    // completed, never fed, and never played — and the playhead the window is
    // anchored on never moves.
    const playhead = 0;
    expect(resolveWindowEnd(playhead, WINDOW_2S, TOTAL, { start: 45_000, end: 70_000 })).toBe(
      70_000,
    );
  });

  it("ignores a fragment that begins beyond the window", () => {
    // The feeder reads 15s ahead whatever the window is, so it asks for
    // fragments well outside it. Honouring those would make a 2s window mean
    // 15s — which is the setting the reader chose, ignored.
    expect(resolveWindowEnd(0, WINDOW_2S, TOTAL, { start: 200_000, end: 225_000 })).toBe(WINDOW_2S);
  });

  it("does not creep: the fragment after a straddling one is left alone", () => {
    const playhead = 0;
    const straddling = resolveWindowEnd(playhead, WINDOW_2S, TOTAL, {
      start: 45_000,
      end: 70_000,
    });
    // Once that one is fed, the next begins past the window and gets no
    // extension — so the window returns to its configured width rather than
    // walking outwards one fragment per tick.
    const next = resolveWindowEnd(playhead, WINDOW_2S, TOTAL, { start: 70_000, end: 95_000 });
    expect(straddling).toBe(70_000);
    expect(next).toBe(WINDOW_2S);
  });

  it("never reaches back behind the playhead", () => {
    // A stale span from before a seek. `Math.max` keeps the window forward.
    expect(resolveWindowEnd(400_000, WINDOW_10S, TOTAL, { start: 10_000, end: 20_000 })).toBe(
      645_577,
    );
  });
});

describe("shouldRefillNow", () => {
  it("holds off on a deficit smaller than one block", () => {
    // What the trickle looked like: one tick of playback at 196 kbps is 2.4 KB,
    // and the loop asked for exactly that, every tick.
    expect(shouldRefillNow(2_457, WINDOW_10S, 300_000, TOTAL, false)).toBe(false);
  });

  it("refills once a block's worth has drained", () => {
    expect(shouldRefillNow(MIN_FETCH_BYTES, WINDOW_10S, 300_000, TOTAL, false)).toBe(true);
  });

  it("caps the gate at half the window, so a narrow window still refills", () => {
    // A 2s window is 49 KB — smaller than a block. Gating on a full block
    // would mean waiting for it to empty, and the margin has to survive the
    // fetch, so half is as long as it can wait.
    const half = Math.floor(WINDOW_2S / 2);
    expect(shouldRefillNow(half - 1, WINDOW_2S, 300_000, TOTAL, false)).toBe(false);
    expect(shouldRefillNow(half, WINDOW_2S, 300_000, TOTAL, false)).toBe(true);
  });

  it("never gates the tail of the file", () => {
    // The last fragment is only fed once every one of its bytes is cached, and
    // the MediaSource is only ended once it is fed. Gating here hung playback
    // a few frames from the end waiting on a chunk nobody would ask for again.
    expect(shouldRefillNow(900, WINDOW_10S, TOTAL, TOTAL, false)).toBe(true);
  });

  it("never gates a feeder that is already short", () => {
    expect(shouldRefillNow(900, WINDOW_10S, 300_000, TOTAL, true)).toBe(true);
  });

  it("does nothing when the window is already full", () => {
    expect(shouldRefillNow(0, WINDOW_10S, 300_000, TOTAL, false)).toBe(false);
    expect(shouldRefillNow(-1, WINDOW_10S, 300_000, TOTAL, false)).toBe(false);
  });
});
