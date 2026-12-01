// Unit tests for `ProgressCadence` - the subscription-driven native
// producer-cadence aggregator (design §10.6). Pure Dart, no FFI / channels: it
// collapses many `everyMs` subscriptions into a single resolved interval per
// `(kind, key)` (min across per-key subscribers + global floor) and pushes only
// the diffs.
//
// Behavioural parity with the RN `progress-cadence.test.ts`, the Swift
// `ProgressCadenceTests.swift`, the Kotlin `ProgressCadenceTest.kt` and the
// Capacitor `progress-cadence.test.ts` matrices.

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/progress_cadence.dart';

const kindDownload = 0;
const kindCache = 1;

class _Recorder {
  final List<List<Object>> pushed = [];
  final List<List<Object>> cleared = [];
  late final ProgressCadence cadence = ProgressCadence(
    (kind, cacheKey, intervalMs) => pushed.add([kind, cacheKey, intervalMs]),
    (kind, cacheKey) => cleared.add([kind, cacheKey]),
  );
}

void main() {
  test('pushes a per-key interval on first subscribe', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, 'a.mp4', 100);
    expect(r.pushed, [
      [kindDownload, 'a.mp4', 100],
    ]);
  });

  test('ignores non-positive everyMs (no push)', () {
    final r = _Recorder();
    final d = r.cadence.register(kindDownload, 'a.mp4', 0);
    expect(r.pushed, isEmpty);
    d();
    expect(r.pushed, isEmpty);
  });

  test('pushes only when the resolved min moves finer (diff-suppression)', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, 'a.mp4', 100);
    r.cadence.register(kindDownload, 'a.mp4', 200); // coarser → no push
    r.cadence.register(kindDownload, 'a.mp4', 50); // finer → push 50
    expect(r.pushed, [
      [kindDownload, 'a.mp4', 100],
      [kindDownload, 'a.mp4', 50],
    ]);
  });

  test('relaxes to the next-finest when the fastest observer leaves', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, 'a.mp4', 200);
    final offFast = r.cadence.register(kindDownload, 'a.mp4', 50);
    offFast();
    expect(r.pushed, [
      [kindDownload, 'a.mp4', 200],
      [kindDownload, 'a.mp4', 50],
      [kindDownload, 'a.mp4', 200],
    ]);
  });

  test('idempotent disposer (second call is a no-op)', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, 'a.mp4', 200);
    final offFast = r.cadence.register(kindDownload, 'a.mp4', 50);
    offFast();
    offFast();
    expect(r.pushed, [
      [kindDownload, 'a.mp4', 200],
      [kindDownload, 'a.mp4', 50],
      [kindDownload, 'a.mp4', 200],
    ]);
  });

  test('clears the key once the last observer leaves', () {
    final r = _Recorder();
    final a = r.cadence.register(kindDownload, 'a.mp4', 50);
    final b = r.cadence.register(kindDownload, 'a.mp4', 50);
    a();
    expect(r.cleared, isEmpty);
    b();
    expect(r.cleared, [
      [kindDownload, 'a.mp4'],
    ]);
  });

  test('a keyless (global) request pushes a "*" floor', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, null, 75);
    expect(r.pushed, [
      [kindDownload, '*', 75],
    ]);
  });

  test('combines the global floor with a finer per-key request', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, null, 500);
    r.cadence.register(kindDownload, 'a.mp4', 40); // min(500,40)=40
    expect(r.pushed, [
      [kindDownload, '*', 500],
      [kindDownload, 'a.mp4', 40],
    ]);
  });

  test('re-pushes affected per-key entries when the global floor changes', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, null, 500);
    r.cadence.register(kindDownload, 'a.mp4', 300); // min(500,300)=300
    r.cadence.register(kindDownload, null, 80); // finer global
    expect(r.pushed, contains(equals([kindDownload, '*', 80])));
    expect(r.pushed, contains(equals([kindDownload, 'a.mp4', 80])));
  });

  test('keeps kinds independent (download vs cache)', () {
    final r = _Recorder();
    r.cadence.register(kindDownload, 'a.mp4', 100);
    r.cadence.register(kindCache, 'a.mp4', 50);
    expect(r.pushed, [
      [kindDownload, 'a.mp4', 100],
      [kindCache, 'a.mp4', 50],
    ]);
  });

  test(
    'per-key falls back to global and is cleared when its own sub leaves',
    () {
      final r = _Recorder();
      r.cadence.register(kindDownload, null, 200);
      final offCacheKey = r.cadence.register(kindDownload, 'a.mp4', 50);
      offCacheKey();
      expect(r.pushed, contains(equals([kindDownload, '*', 200])));
      expect(r.cleared, contains(equals([kindDownload, 'a.mp4'])));
    },
  );
}
