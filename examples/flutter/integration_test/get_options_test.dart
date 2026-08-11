/// End-to-end GetOptions field-set parity tests for test-app-flutter.
///
/// These are the Flutter-side anchors for the cross-SDK config + per-request
/// shape alignment closed in §C20-B5 (PRE_RELEASE_AUDIT.md). Bucket B5 added
/// `priority` to Swift / Kotlin / Flutter / Capacitor `GetOptions` and `pinned`
/// to Flutter `GetOptions` — both fields had no Flutter-side E2E coverage
/// before this file because `pinned` was hard-coded to `0` at the C ↔ Dart
/// boundary and `priority` simply didn't exist on the Dart `GetOptions`
/// surface.
///
/// Mirrors:
///   • Swift   — MediaCacheGetOptionsTests.testPriorityOrderingDrivesQueueOrder
///   • Kotlin  — MediaCacheInstrumentedTest.priorityOrderingDrivesQueueOrder
///   • RN      — TestRunnerScreen `getoptions-pinned-survives-eviction`
///                                + `getoptions-priority-ordering`
///   • Capacitor — TestRunnerPage `getoptions-*` + .maestro/57-58 flows
///
/// Run with:
///   flutter test integration_test/get_options_test.dart -d <device_id>
library get_options_test;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_get_options_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  /// Poll `stats()` until the download queue has the shape [pred] wants, and
  /// report whether it ever got there.
  ///
  /// For a test whose subject is queue behaviour, the queue's own counters are
  /// the only honest way to know a request has reached the engine: `get()`
  /// completes far too late to observe, and a fixed delay is a guess about a
  /// device we do not control. On a CI emulator down to 500 MB of free memory
  /// that guess was wrong, and the Capacitor twin of this test reported a
  /// priority bug that did not exist.
  Future<bool> waitForQueue(
    MediaCache cache,
    bool Function(CacheStats) pred, {
    Duration timeout = const Duration(seconds: 5),
  }) async {
    final deadline = DateTime.now().add(timeout);
    while (DateTime.now().isBefore(deadline)) {
      if (pred(await cache.stats())) return true;
      await Future<void>.delayed(const Duration(milliseconds: 50));
    }
    return false;
  }

  Future<MediaCache> makeCache({
    int maxSizeBytes = 50 * 1024 * 1024,
    int maxConcurrentDownloads = 4,
  }) async {
    final runDir =
        '$basePath/${DateTime.now().microsecondsSinceEpoch}-${maxConcurrentDownloads}c';
    return MediaCache.create(
      config: CacheConfig(
        basePath: runDir,
        maxSizeBytes: maxSizeBytes,
        maxConcurrentDownloads: maxConcurrentDownloads,
        defaultTTL: -1,
        logLevel: LogLevel.debug,
      ),
    );
  }

  // ── GetOptions.pinned: fetch-time pinned entries survive eviction ──
  testWidgets(
    'GetOptions(pinned: true): fetch-time pinned entry survives forced eviction',
    (tester) async {
      // Budget sized so the pinned 20 KB asset + one 30 KB asset fits
      // but a 4th get forces eviction. With pinned/a protected, only
      // free/* should be evicted. The pinned flag must round-trip via
      // `getEntry` so the C ↔ Dart binding wires `mc_get_options_t.pinned`
      // correctly (regression guard for the pre-B5 hardcoded `0`).
      final cache = await makeCache(maxSizeBytes: 60 * 1024);
      try {
        final tag = '${DateTime.now().microsecondsSinceEpoch}';
        await cache.get(
          '$_testServerBase/image/a?pinned=a-$tag',
          options: GetOptions(pinned: true, cacheKey: 'pinned/a'),
        );
        await cache.get(
          '$_testServerBase/image/c?pinned=b-$tag',
          options: const GetOptions(cacheKey: 'free/b'),
        );
        await cache.get(
          '$_testServerBase/image/c?pinned=c-$tag',
          options: const GetOptions(cacheKey: 'free/c'),
        );
        await cache.get(
          '$_testServerBase/image/c?pinned=d-$tag',
          options: const GetOptions(cacheKey: 'free/d'),
        );

        final hasPinnedA = await cache.has('pinned/a');
        final hasFreeB = await cache.has('free/b');
        final hasFreeC = await cache.has('free/c');
        final hasFreeD = await cache.has('free/d');
        final entry = await cache.getEntry('pinned/a');

        expect(hasPinnedA, isTrue,
            reason: 'pinned/a (fetched with pinned: true) must survive '
                'forced eviction — proves mc_get_options_t.pinned is '
                'wired through the Dart FFI layer (B5 fix)');
        expect(entry, isNotNull,
            reason: 'getEntry(pinned/a) must return the surviving entry');
        expect(entry!.pinned, isTrue,
            reason: 'CacheEntry.pinned must round-trip true after a '
                'GetOptions(pinned: true) fetch');

        final someFreeEvicted =
            !(hasFreeB && hasFreeC && hasFreeD);
        expect(someFreeEvicted, isTrue,
            reason: 'at least one free/* entry must have been evicted '
                'to prove the cache actually exceeded budget; got '
                'hasFreeB=$hasFreeB hasFreeC=$hasFreeC hasFreeD=$hasFreeD');
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── GetOptions.priority: queue order under maxConcurrentDownloads = 1 ──
  testWidgets(
    'GetOptions(priority): high → normal → low under maxConcurrentDownloads = 1',
    (tester) async {
      // With `maxConcurrentDownloads = 1` the C++ download manager
      // runs a single worker thread, so the priority queue's `top()`
      // ordering is the only thing that decides which pending request
      // runs next. We park the slot on a slow blocker (6000 ms via
      // `__delay_ms`) then enqueue three siblings at low / normal /
      // high in inverse priority order so the assertion proves
      // priority — not enqueue-order — drives completion.
      final cache = await makeCache(maxConcurrentDownloads: 1);
      try {
        final tag = '${DateTime.now().microsecondsSinceEpoch}';
        final blockerUrl =
            '$_testServerBase/image/a?prio=blocker-$tag&__delay_ms=6000';
        final lowUrl = '$_testServerBase/image/a?prio=low-$tag';
        final normalUrl = '$_testServerBase/image/a?prio=normal-$tag';
        final highUrl = '$_testServerBase/image/a?prio=high-$tag';

        final order = <String>[];
        // Park slot 0 on the blocker first so the queue actually has
        // pending work for priority to act on. Use NORMAL so it
        // doesn't accidentally get bumped if a later HIGH request
        // beats it to the queue.
        final blocker = cache.get(
          blockerUrl,
          options: const GetOptions(priority: DownloadPriority.normal),
        );
        // Wait for the worker to actually pick the blocker up. This used
        // to be a 50 ms delay, and the whole assertion rests on it: with
        // the slot still free, the first sibling to arrive runs straight
        // away and priority never gets a say. That is what a loaded CI
        // emulator produced for the Capacitor twin of this test — `low`
        // first, order ["low","high","normal"], read as a priority bug.
        final parked = await waitForQueue(
            cache, (s) => s.activeDownloads >= 1);
        expect(parked, isTrue,
            reason: 'the blocker never took the only download slot, so '
                'nothing below would be measuring priority');

        // Submit in inverse priority order on purpose: enqueue order
        // is low → normal → high but completion order should reorder
        // to high → normal → low because of the C++ priority queue.
        final lowF = cache
            .get(lowUrl,
                options: const GetOptions(priority: DownloadPriority.low))
            .then((_) => order.add('low'));
        final normalF = cache
            .get(normalUrl,
                options: const GetOptions(priority: DownloadPriority.normal))
            .then((_) => order.add('normal'));
        final highF = cache
            .get(highUrl,
                options: const GetOptions(priority: DownloadPriority.high))
            .then((_) => order.add('high'));

        // All three have to be waiting *together* before the slot frees,
        // or the queue never has to choose between them. Checked rather
        // than assumed, so a device too slow to get them there says so
        // instead of failing as a wrong order.
        final allQueued = await waitForQueue(
            cache, (s) => s.queuedDownloads >= 3);

        await Future.wait<void>([blocker, lowF, normalF, highF]);

        expect(allQueued, isTrue,
            reason: 'only some siblings reached the queue before the '
                'blocker finished, so the queue never had to order all '
                'three; completion order was $order');
        expect(order, equals(<String>['high', 'normal', 'low']),
            reason: 'expected priority queue to reorder pending work '
                'to high → normal → low, got $order');
      } finally {
        await cache.dispose();
      }
    },
  );
}
