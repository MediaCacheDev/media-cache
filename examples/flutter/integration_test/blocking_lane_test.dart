/// Integration tests for the bounded lanes the Flutter plugin runs blocking
/// native calls on (see `docs/refcounted-cancellation-design.md` §4.3).
///
/// A native `get()` is synchronous down in the C++ core, so it occupies a thread
/// until its download ends — and since refcounted cancellation, a caller giving
/// up no longer cuts that wait short. Left on an unbounded pool, a screen that
/// mounts and cancels the same URL through one long download grows the pool a
/// thread at a time. So `FlutterMediaCachePlugin` submits these calls to a lane
/// with a ceiling (`getLane` / `videoLane` on both platforms).
///
/// The ceiling is invisible from Dart, which is exactly why it needs testing
/// here rather than in a unit test: what is observable is whether work queued
/// past it still completes, whether one caller's cancel takes the download away
/// from another, and whether cheap calls stay responsive while the lane is full.
///
/// Run with:
///   flutter test integration_test/blocking_lane_test.dart
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

Future<void> _resetCounts() async {
  final client = HttpClient();
  try {
    final req = await client.postUrl(Uri.parse('$_testServerBase/_counts/reset'));
    final resp = await req.close();
    if (resp.statusCode != 200) {
      throw StateError('counter reset failed: HTTP ${resp.statusCode}');
    }
    await resp.drain<void>();
  } finally {
    client.close(force: true);
  }
}

Future<int> _countFor(String fullUrl) async {
  final pathAndQuery = fullUrl.replaceFirst(_testServerBase, '');
  final client = HttpClient();
  try {
    final req = await client.getUrl(Uri.parse(
        '$_testServerBase/_counts?url=${Uri.encodeComponent(pathAndQuery)}'));
    final resp = await req.close();
    final body = await resp.transform(utf8.decoder).join();
    return ((jsonDecode(body) as Map<String, dynamic>)['count'] as num).toInt();
  } finally {
    client.close(force: true);
  }
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late MediaCache cache;
  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_blocking_lane_test';
    final testDir = Directory(basePath);
    if (testDir.existsSync()) {
      testDir.deleteSync(recursive: true);
    }
  });

  setUp(() async {
    cache = await MediaCache.create(
      config: CacheConfig(
        basePath: basePath,
        maxSizeBytes: 50 * 1024 * 1024,
        logLevel: LogLevel.debug,
      ),
    );
    await cache.clear();
  });

  tearDown(() async {
    await cache.dispose();
  });

  group('bounded lane', () {
    testWidgets('more concurrent gets than the ceiling all still resolve',
        (tester) async {
      // Comfortably over the widest ceiling any device gets (32), each URL
      // distinct so none of them dedupe onto one download, and each slow enough
      // that the early ones are still parked when the late ones are submitted —
      // otherwise the lane would never actually fill.
      const n = 48;
      final token = 'lane-width-${DateTime.now().microsecondsSinceEpoch}';
      final results = await Future.wait(
        List.generate(
          n,
          (i) => cache.get('$_testServerBase/image/a?$token=$i&__delay_ms=150'),
        ),
      );

      // Work waiting its turn must not mean work lost. A call that never
      // settles fails as a test timeout; one that settles empty fails here.
      expect(results.length, equals(n));
      expect(results.every((r) => r != null), isTrue,
          reason: 'every caller should receive an entry');
      expect(results.every((r) => (r?.sizeBytes ?? 0) > 0), isTrue,
          reason: 'every caller should receive bytes');
      expect(results.map((r) => r!.key).toSet().length, equals(n),
          reason: 'each distinct URL should land as its own entry');
    }, timeout: const Timeout(Duration(seconds: 120)));

    testWidgets('cancelling callers does not take the download from the last one',
        (tester) async {
      await _resetCounts();

      // K under the narrowest ceiling (8) so every caller is admitted at once
      // and registers with the core. Were some still queued in the lane, the
      // admitted ones could all cancel before the queued ones arrived, the
      // download would end with nobody waiting, and the rest would refetch — a
      // legitimate outcome, but not the one under test here.
      const k = 6;
      final token = 'lane-cancel-${DateTime.now().microsecondsSinceEpoch}';
      final url = '$_testServerBase/image/b?$token=1&__delay_ms=1500';

      final startedAt = DateTime.now();
      final handles = List.generate(k, (_) => cache.getLive(url));
      // Give them a moment to reach the core, then all but the last leaves.
      await Future<void>.delayed(const Duration(milliseconds: 250));
      for (final h in handles.take(k - 1)) {
        h.cancel();
      }

      final survivor = handles.last;
      final entry = await survivor.asFuture.timeout(const Duration(seconds: 30));
      final elapsedMs = DateTime.now().difference(startedAt).inMilliseconds;

      // Had the 1500 ms transfer finished inside the 250 ms before the cancels,
      // everything below would hold trivially. This is what makes the case
      // meaningful: the cancels landed while the download was still running.
      expect(elapsedMs, greaterThan(1200),
          reason: 'the cancels must land mid-download, took ${elapsedMs}ms');

      // Before subscriber-aware cancel, the first of the five cancels aborted
      // the shared transfer and this caller lost its bytes.
      expect(entry, isNotNull, reason: 'the survivor must still be served');
      // The `!` is needed on device, where `asFuture` is `Future<CachedMedia?>`.
      // `flutter analyze` on the host resolves the desktop stub, whose
      // non-nullable signature makes it look redundant.
      expect(entry!.sizeBytes, greaterThan(0));
      expect(await _countFor(url), equals(1),
          reason: 'the transfer should survive the cancels as one fetch');

      for (final h in handles) {
        h.dispose();
      }
    }, timeout: const Timeout(Duration(seconds: 60)));

    testWidgets('a cheap call answers while the lane is full of parked gets',
        (tester) async {
      // Enough parked fetches to fill the narrowest ceiling, held long enough
      // that a `stats()` sharing their lane could not possibly answer first.
      // Ordering rather than a stopwatch, so a slow emulator cannot make this
      // flaky.
      final token = 'lane-split-${DateTime.now().microsecondsSinceEpoch}';
      final order = <String>[];
      final parked = List.generate(
        10,
        (i) => cache
            .get('$_testServerBase/image/c?$token=$i&__delay_ms=3000')
            .then<void>((_) => order.add('get'))
            .catchError((_) => order.add('get')),
      );

      final stats = await cache.stats();
      order.add('stats');

      // `stats()` is deliberately not on the fetch lane. If someone routes it
      // there, it queues behind ten three-second downloads and this inverts.
      expect(order.first, equals('stats'),
          reason: 'stats() queued behind the parked fetches: $order');
      expect(stats.entryCount, isA<int>());

      await Future.wait(parked);
    }, timeout: const Timeout(Duration(seconds: 120)));
  });
}
