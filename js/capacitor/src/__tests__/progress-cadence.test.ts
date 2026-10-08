/**
 * Unit tests for the subscription-driven native producer cadence aggregator
 * (design §10.6). This is the Capacitor-side ref-count + min collapser that
 * turns many `handle.on(…, {everyMs})` subscriptions into a single resolved
 * interval per key and pushes only the diffs to the native
 * `setProgressCadence` / `clearProgressCadence` plugin methods.
 *
 * Behavioural parity with the RN `progress-cadence.test.ts`, the Swift
 * `ProgressCadenceTests.swift` and the Kotlin `ProgressCadenceTest.kt` matrices.
 */
import { describe, it, expect, vi } from 'vitest';

import { NativeProgressCadence } from '../progress-cadence';

const KIND_DOWNLOAD = 0;
const KIND_CACHE = 1;

type PushCall = [kind: number, cacheKey: string, intervalMs: number];
type ClearCall = [kind: number, cacheKey: string];

function make() {
  const pushed: PushCall[] = [];
  const cleared: ClearCall[] = [];
  const push = vi.fn((kind: number, cacheKey: string, intervalMs: number) => {
    pushed.push([kind, cacheKey, intervalMs]);
  });
  const clear = vi.fn((kind: number, cacheKey: string) => {
    cleared.push([kind, cacheKey]);
  });
  const cadence = new NativeProgressCadence(push, clear);
  return { cadence, push, clear, pushed, cleared };
}

describe('NativeProgressCadence', () => {
  it('pushes a per-key interval on first subscribe', () => {
    const { cadence, pushed } = make();
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 100);
    expect(pushed).toEqual([[KIND_DOWNLOAD, 'a.mp4', 100]]);
  });

  it('ignores non-positive / missing everyMs (no bridge call)', () => {
    const { cadence, push } = make();
    const d1 = cadence.register(KIND_DOWNLOAD, 'a.mp4', 0);
    const d2 = cadence.register(KIND_DOWNLOAD, 'a.mp4', undefined);
    expect(push).not.toHaveBeenCalled();
    d1();
    d2();
    expect(push).not.toHaveBeenCalled();
  });

  it('pushes only when the resolved min moves finer (diff-suppression)', () => {
    const { cadence, pushed } = make();
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 100);
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 200);
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 50);
    expect(pushed).toEqual([
      [KIND_DOWNLOAD, 'a.mp4', 100],
      [KIND_DOWNLOAD, 'a.mp4', 50],
    ]);
  });

  it('relaxes to the next-finest when the fastest observer leaves', () => {
    const { cadence, pushed } = make();
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 200);
    const offFast = cadence.register(KIND_DOWNLOAD, 'a.mp4', 50);
    offFast();
    expect(pushed).toEqual([
      [KIND_DOWNLOAD, 'a.mp4', 200],
      [KIND_DOWNLOAD, 'a.mp4', 50],
      [KIND_DOWNLOAD, 'a.mp4', 200],
    ]);
  });

  it('clears the key once the last observer leaves', () => {
    const { cadence, cleared } = make();
    const a = cadence.register(KIND_DOWNLOAD, 'a.mp4', 50);
    const b = cadence.register(KIND_DOWNLOAD, 'a.mp4', 50);
    a();
    expect(cleared).toEqual([]);
    b();
    expect(cleared).toEqual([[KIND_DOWNLOAD, 'a.mp4']]);
  });

  it("a keyless (global) request pushes a '*' floor", () => {
    const { cadence, pushed } = make();
    cadence.register(KIND_DOWNLOAD, null, 75);
    expect(pushed).toEqual([[KIND_DOWNLOAD, '*', 75]]);
  });

  it('combines the global floor with a finer per-key request', () => {
    const { cadence, pushed } = make();
    cadence.register(KIND_DOWNLOAD, null, 500);
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 40);
    expect(pushed).toEqual([
      [KIND_DOWNLOAD, '*', 500],
      [KIND_DOWNLOAD, 'a.mp4', 40],
    ]);
  });

  it('re-pushes affected per-key entries when the global floor changes', () => {
    const { cadence, pushed } = make();
    const offGlobalCoarse = cadence.register(KIND_DOWNLOAD, null, 500);
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 300);
    expect(pushed).toEqual([
      [KIND_DOWNLOAD, '*', 500],
      [KIND_DOWNLOAD, 'a.mp4', 300],
    ]);
    cadence.register(KIND_DOWNLOAD, null, 80);
    expect(pushed).toContainEqual([KIND_DOWNLOAD, '*', 80]);
    expect(pushed).toContainEqual([KIND_DOWNLOAD, 'a.mp4', 80]);
    offGlobalCoarse();
  });

  it('keeps kinds independent (download vs cache)', () => {
    const { cadence, pushed } = make();
    cadence.register(KIND_DOWNLOAD, 'a.mp4', 100);
    cadence.register(KIND_CACHE, 'a.mp4', 50);
    expect(pushed).toEqual([
      [KIND_DOWNLOAD, 'a.mp4', 100],
      [KIND_CACHE, 'a.mp4', 50],
    ]);
  });

  it('does not clear a key that still has the global floor as its resolved value', () => {
    const { cadence, pushed, cleared } = make();
    cadence.register(KIND_DOWNLOAD, null, 200);
    const offCacheKey = cadence.register(KIND_DOWNLOAD, 'a.mp4', 50);
    offCacheKey();
    expect(pushed).toContainEqual([KIND_DOWNLOAD, '*', 200]);
    expect(cleared).toContainEqual([KIND_DOWNLOAD, 'a.mp4']);
  });
});
