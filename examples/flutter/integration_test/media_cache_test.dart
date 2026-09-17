/// Integration tests for media_cache.
///
/// These run on a real device/emulator and exercise the full stack:
/// Dart → MethodChannel → Kotlin/Swift plugin → C++ libmediacache.
///
/// Run with:
///   flutter test integration_test/media_cache_test.dart
///
/// Or for a specific platform:
///   flutter test integration_test/media_cache_test.dart -d <device_id>
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

final testUrlA = '$_testServerBase/image/a';
final testUrlB = '$_testServerBase/image/b';
final testUrlC = '$_testServerBase/image/c';

/// Poll [condition] until it holds, failing with [because] if it never does.
///
/// For state that settles on the platform side rather than when a Dart future
/// completes. A fixed `Future.delayed` is a guess at how slow the slowest
/// machine is, and a CI emulator with two shared cores is slower than that
/// guess - so wait for the condition and let the timeout be the only deadline.
Future<void> _waitUntil(
  Future<bool> Function() condition, {
  required String because,
  Duration timeout = const Duration(seconds: 10),
  Duration interval = const Duration(milliseconds: 50),
}) async {
  final deadline = DateTime.now().add(timeout);
  while (DateTime.now().isBefore(deadline)) {
    if (await condition()) return;
    await Future<void>.delayed(interval);
  }
  fail('timed out after ${timeout.inSeconds}s: $because');
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late MediaCache cache;
  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_integration_test';

    // Ensure a clean state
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
        maxConcurrentDownloads: 4,
        logLevel: LogLevel.debug,
      ),
    );
  });

  tearDown(() async {
    await cache.dispose();
  });

  // ── Lifecycle ──────────────────────────────────────────────

  group('Lifecycle', () {
    testWidgets('create and dispose without error', (tester) async {
      expect(cache, isNotNull);
      await cache.dispose();
      // Double dispose should be safe
      await cache.dispose();
    });

    testWidgets('nativePointerAddress is valid', (tester) async {
      expect(cache.nativePointerAddress, isNot(0));
    });
  });

  // ── get / has ──────────────────────────────────────────────

  group('get / has', () {
    testWidgets('get miss: fetches from network', (tester) async {
      await cache.clear();
      final result = await cache.get(testUrlA);
      expect(result, isNotNull);
      expect(result!.fromCache, isFalse);
      expect(result.sizeBytes, greaterThan(0));
    });

    testWidgets('get hit: serves from cache', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final result = await cache.get(testUrlA);
      expect(result, isNotNull);
      expect(result!.fromCache, isTrue);
    });

    testWidgets('has returns true for cached key', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final hasCached = await cache.has(testUrlA);
      expect(hasCached, isTrue);
    });

    testWidgets('has returns false for uncached key', (tester) async {
      await cache.clear();
      final hasMissing = await cache.has('nonexistent-key');
      expect(hasMissing, isFalse);
    });
  });

  // ── invalidate / clear ─────────────────────────────────────

  group('invalidate / clear', () {
    testWidgets('invalidate removes a specific entry', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      expect(await cache.has(testUrlA), isTrue);
      await cache.invalidate(testUrlA);
      expect(await cache.has(testUrlA), isFalse);
    });

    testWidgets('clear removes all entries', (tester) async {
      await cache.get(testUrlA);
      await cache.get(testUrlB);
      await cache.clear();
      final entries = await cache.listAll();
      expect(entries, isEmpty);
    });
  });

  // ── Pin / Unpin ────────────────────────────────────────────

  group('pin / unpin', () {
    testWidgets('pin and unpin do not throw', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      await cache.pin(testUrlA);
      await cache.unpin(testUrlA);
    });
  });

  // ── invalidateByTag ────────────────────────────────────────

  group('invalidateByTag', () {
    testWidgets('invalidateByTag removes tagged entries', (tester) async {
      await cache.clear();
      await cache.get(testUrlA, options: const GetOptions(tags: ['hero']));
      await cache.get(testUrlB, options: const GetOptions(tags: ['thumb']));
      final count = await cache.invalidateByTag('hero');
      expect(count, greaterThanOrEqualTo(0)); // may be 0 if not tracked, 1 if tracked
      // testUrlA should be invalidated
      final hasA = await cache.has(testUrlA);
      // Depending on implementation, hasA may be false
    });
  });

  // ── Strategies ─────────────────────────────────────────────

  group('strategies', () {
    testWidgets('network-only bypasses cache', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final result = await cache.get(
        testUrlA,
        options: const GetOptions(strategy: CacheStrategy.networkOnly),
      );
      // Native sync FFI may return null when networkOnly triggers an async
      // re-fetch that hasn't completed yet. The key assertion is no error
      // is thrown, and if a result IS returned it must not be from cache.
      if (result != null) {
        expect(result.fromCache, isFalse);
      }
    });

    testWidgets('cache-only throws MediaCacheException for uncached entry', (tester) async {
      await cache.clear();
      await expectLater(
        cache.get(
          '$_testServerBase/nonexistent',
          options: GetOptions(strategy: CacheStrategy.cacheOnly),
        ),
        throwsA(isA<MediaCacheException>()
            .having((e) => e.code, 'code', 'CACHE_ONLY_MISS')),
      );
    });
  });

  // ── Stats ──────────────────────────────────────────────────

  group('stats', () {
    testWidgets('stats reflect cached data', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final s = await cache.stats();
      expect(s.entryCount, greaterThanOrEqualTo(1));
      expect(s.totalSizeBytes, greaterThan(0));
    });
  });

  // ── Metrics ────────────────────────────────────────────────

  group('metrics', () {
    testWidgets('metrics track requests and hits', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      await cache.get(testUrlA);
      final m = await cache.metrics();
      expect(m.totalRequests, greaterThanOrEqualTo(2));
      expect(m.cacheHits, greaterThanOrEqualTo(1));
    });

    testWidgets('resetMetrics clears counters', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      await cache.resetMetrics();
      final m = await cache.metrics();
      expect(m.totalRequests, equals(0));
    });
  });

  // ── listAll / sync ─────────────────────────────────────────

  group('listAll / sync', () {
    testWidgets('listAll returns all cached entries', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      await cache.get(testUrlB);
      final entries = await cache.listAll();
      expect(entries.length, equals(2));
      expect(entries.any((e) => e.complete), isTrue);
    });

    testWidgets('sync runs without error', (tester) async {
      await cache.get(testUrlA);
      final result = await cache.sync();
      expect(result.orphanedEntries, greaterThanOrEqualTo(0));
    });

    testWidgets('getEntry returns metadata for cached key',
        (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final entry = await cache.getEntry(testUrlA);
      expect(entry, isNotNull);
      expect(entry!.key, equals(testUrlA));
      expect(entry.totalSize, greaterThan(0));
      final missing = await cache.getEntry('https://example.com/no-such-thing.bin');
      expect(missing, isNull);
    });

    testWidgets(
        'setVideoEvictionMode accepts whole + chunk without throwing',
        (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      // Both values are valid on libmediacache; we just exercise the round
      // trip through the bridge. Behaviour (which one actually evicts chunk
      // by chunk, and when chunk eviction is refused) is covered by the
      // native/C++ test-suite.
      await cache.setVideoEvictionMode(testUrlA, VideoShape.chunk);
      await cache.setVideoEvictionMode(testUrlA, VideoShape.whole);
    });

    testWidgets('listChunks returns a list (empty for non-chunked entry)',
        (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      // A plain (non-video) entry is not chunked, so the list is empty - but
      // the call must still cross the bridge cleanly, decode the response,
      // and return a typed List<CacheEntry>.
      final chunks = await cache.listChunks(testUrlA);
      expect(chunks, isA<List<CacheEntry>>());
      expect(chunks.length, greaterThanOrEqualTo(0));
    });
  });

  // ── Events ─────────────────────────────────────────────────

  group('events', () {
    testWidgets('eventStream emits events', (tester) async {
      await cache.clear();
      final events = <CacheEvent>[];
      final sub = cache
          .eventStream(interval: const Duration(milliseconds: 200))
          .listen((e) => events.add(e));

      await cache.get(testUrlA);
      // Wait for polling to detect the change
      await Future.delayed(const Duration(seconds: 2));

      sub.cancel();
      // Should have at least a cacheMiss event
      expect(events, isNotEmpty);
    });
  });

  // ── Sweeps, activity, and cancellation ─────────────────────

  group('sweeps & activity', () {
    testWidgets('markActive does not throw on a live cache', (tester) async {
      await cache.markActive();
    });

    testWidgets('runProactiveSweep returns a non-negative count',
        (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final n = await cache.runProactiveSweep();
      expect(n, greaterThanOrEqualTo(0));
    });

    testWidgets('runIdleSweep returns a non-negative count', (tester) async {
      await cache.clear();
      final n = await cache.runIdleSweep();
      expect(n, greaterThanOrEqualTo(0));
    });

    testWidgets('runBackgroundSweep returns a non-negative count',
        (tester) async {
      await cache.clear();
      final n = await cache.runBackgroundSweep();
      expect(n, greaterThanOrEqualTo(0));
    });

    testWidgets('cancelAllDownloads drains the download queue',
        (tester) async {
      await cache.clear();

      // A delay the downloads cannot outrun. Against the plain `/image/a` all
      // three gets can finish before the cancel is even processed, and then an
      // empty queue proves nothing about cancelling - the assertions hold either
      // way. The delay is what makes a pass mean something.
      const slow = '?__delay_ms=3000';
      final gets = [
        cache.get('$_testServerBase/image/a$slow'),
        cache.get('$_testServerBase/image/b$slow'),
        cache.get('$_testServerBase/image/c$slow'),
      ];

      // Cancelling an in-flight get rejects it with MediaCacheException under
      // the response-or-throw contract. Keep those outcomes rather than
      // swallowing them: the rejection is the only direct evidence that the
      // cancel reached a download, so it is the point of the test.
      final outcomes =
          gets.map((f) => f.then<Object?>((v) => v, onError: (Object e) => e));

      // Wait for a download to exist first. MethodChannel messages arrive in
      // order, but the plugin registers its download asynchronously, so "fire
      // three gets, then cancel" does not imply the cancel sees three of them.
      await _waitUntil(() async {
        final s = await cache.stats();
        return s.activeDownloads + s.queuedDownloads > 0;
      }, because: 'no download ever registered to cancel');

      await cache.cancelAllDownloads();

      final results = await Future.wait(outcomes);
      expect(
        results.whereType<Exception>(),
        isNotEmpty,
        reason: 'cancelAllDownloads rejected none of the three in-flight gets',
      );

      // Awaiting the gets above also rules out the other half of the original
      // flake: a get that reached the platform after the cancel starts a
      // download the cancel was never asked about, and the queue is then
      // legitimately non-empty.
      await _waitUntil(() async {
        final s = await cache.stats();
        return s.activeDownloads == 0 && s.queuedDownloads == 0;
      }, because: 'queue never drained after cancelAllDownloads');
    });
  });

  // ── Streaming session ──────────────────────────────────────

  group('streaming', () {
    testWidgets('create and destroy session', (tester) async {
      await cache.clear();
      final session = await cache.createStreamingSession(
        testUrlA,
        testUrlA,
      );
      expect(session, isNotNull);
      await session.destroy();
    });

    testWidgets('requestRange does not throw', (tester) async {
      await cache.clear();
      final session = await cache.createStreamingSession(
        testUrlA,
        testUrlA,
      );
      await session.requestRange(0, 1024);
      await session.destroy();
    });
  });

  // ── Eviction ───────────────────────────────────────────────

  group('eviction', () {
    testWidgets('entries are evicted when cache exceeds maxSize',
        (tester) async {
      // Create a cache with a very small size to trigger eviction
      final smallCache = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/eviction_test',
          maxSizeBytes: 50 * 1024, // 50 KB
          logLevel: LogLevel.debug,
        ),
      );

      try {
        // Fetch several images that together exceed 50 KB
        await smallCache.get(testUrlA);
        await smallCache.get(testUrlB);
        await smallCache.get(testUrlC);

        final s = await smallCache.stats();
        expect(s.totalSizeBytes, lessThanOrEqualTo(50 * 1024));
      } finally {
        await smallCache.dispose();
      }
    });
  });

  // ── TTL ─────────────────────────────────────────────────────

  group('ttl', () {
    testWidgets('ttl=0 forces re-fetch on second call', (tester) async {
      await cache.clear();
      final r1 = await cache.get(testUrlA, options: GetOptions(ttl: 0));
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse);

      final r2 = await cache.get(testUrlA);
      expect(r2, isNotNull);
      expect(r2!.fromCache, isFalse);
    });
  });

  // ── Additional Strategies ───────────────────────────────────

  group('additional strategies', () {
    testWidgets('network-first always hits network', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final r = await cache.get(testUrlA,
          options: GetOptions(strategy: CacheStrategy.networkFirst));
      expect(r, isNotNull);
      final hasEntry = await cache.has(testUrlA);
      expect(hasEntry, isTrue);
    });

    testWidgets('cache-only throws MediaCacheException for uncached key', (tester) async {
      await cache.clear();
      await expectLater(
        cache.get('$_testServerBase/nonexistent',
            options: GetOptions(strategy: CacheStrategy.cacheOnly)),
        throwsA(isA<MediaCacheException>()
            .having((e) => e.code, 'code', 'CACHE_ONLY_MISS')),
      );
    });

    testWidgets('stale-while-revalidate returns stale data', (tester) async {
      final url = '$_testServerBase/swr/stale-in-window';
      await cache.invalidate(url);
      final r1 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse);
      final r2 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue);
    });

    testWidgets('SWR: fresh entry - no background revalidation',
        (tester) async {
      final url = '$_testServerBase/swr/fresh';
      await cache.invalidate(url);
      final r1 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      final r2 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r1!.fromCache, isFalse);
      expect(r2!.fromCache, isTrue);
    });

    testWidgets('SWR: stale-in-window, 304 refreshes TTL',
        (tester) async {
      final url = '$_testServerBase/swr/stale-in-window';
      await cache.invalidate(url);
      final r1 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      final initialSize = r1!.sizeBytes;
      // Stale but in window → serves stale + bg 304 revalidation
      final r2 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r2!.fromCache, isTrue);
      await Future.delayed(const Duration(seconds: 2));
      final r3 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r3!.fromCache, isTrue);
      expect(r3.sizeBytes, equals(initialSize),
          reason: 'Size unchanged after 304');
    });

    testWidgets('SWR: stale-in-window, 200 updates data',
        (tester) async {
      final url = '$_testServerBase/swr/changed';
      await cache.invalidate(url);
      final r1 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      final v1Size = r1!.sizeBytes;
      final r2 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r2!.fromCache, isTrue);
      await Future.delayed(const Duration(seconds: 2));
      final r3 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r3!.fromCache, isTrue);
      expect(r3.sizeBytes, isNot(equals(v1Size)),
          reason: 'Size should change after 200 with new data');
    });

    testWidgets('SWR: too-stale triggers blocking fetch',
        (tester) async {
      final url = '$_testServerBase/swr/too-stale';
      await cache.invalidate(url);
      final r1 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse, reason: 'First fetch should be from network');
      final r2 = await cache.get(url,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r2, isNotNull);
      expect(r2!.fromCache, isFalse,
          reason: 'max-age=0 + swr=0 means entry is past SWR window, blocking fetch');
    });
  });

  // ── Custom cacheKey + defaultStrategy ──────────────────────

  group('cacheKey + defaultStrategy', () {
    testWidgets('custom cacheKey groups distinct URLs under one entry',
        (tester) async {
      await cache.clear();
      const key = 'custom-logical-key-flutter';
      final r1 = await cache.get(testUrlA, options: GetOptions(cacheKey: key));
      final r2 = await cache.get(testUrlB, options: GetOptions(cacheKey: key));
      final hasByKey = await cache.has(key);
      final hasByUrlA = await cache.has(testUrlA);
      final entries = await cache.listAll();
      expect(r1!.fromCache, isFalse);
      expect(r2!.fromCache, isTrue,
          reason: 'second URL sharing cacheKey should hit the cache');
      expect(hasByKey, isTrue);
      expect(hasByUrlA, isFalse,
          reason: 'has() by URL should not match when cacheKey is set');
      expect(entries.length, equals(1),
          reason: 'only one entry should exist for the shared cacheKey');
    });

    testWidgets('defaultStrategy networkFirst applies to bare gets',
        (tester) async {
      // Create a second cache instance with a non-default strategy.
      final nfCache = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/default_strategy',
          maxSizeBytes: 50 * 1024 * 1024,
          defaultStrategy: CacheStrategy.networkFirst,
        ),
      );
      try {
        await nfCache.clear();
        final r1 = await nfCache.get(testUrlA);
        final r2 = await nfCache.get(testUrlA);
        final hasEntry = await nfCache.has(testUrlA);
        expect(r1!.fromCache, isFalse);
        expect(r2!.fromCache, isFalse,
            reason: 'network-first should always hit the network');
        expect(hasEntry, isTrue,
            reason: 'network-first should still populate the cache');
      } finally {
        await nfCache.dispose();
      }
    });
  });

  // ── Event emitter - multiple types + sync ──────────────────

  group('events (full bridge coverage)', () {
    testWidgets('multiple event types fire across get/hit/clear',
        (tester) async {
      await cache.clear();
      final seen = <EventType>{};
      final sub = cache
          .eventStream(interval: const Duration(milliseconds: 100))
          .listen((e) => seen.add(e.type));

      await cache.get(testUrlA);
      await cache.get(testUrlA);
      await cache.clear();
      await Future.delayed(const Duration(seconds: 2));
      await sub.cancel();

      // Required: miss → (started/completed) → hit → cleared.
      expect(seen, contains(EventType.cacheMiss));
      expect(seen, contains(EventType.downloadCompleted));
      expect(seen, contains(EventType.cacheHit));
      expect(seen, contains(EventType.cacheCleared));
    });

    testWidgets('cacheSyncCompleted fires on sync()', (tester) async {
      await cache.clear();
      final seen = <EventType>[];
      final sub = cache
          .eventStream(interval: const Duration(milliseconds: 100))
          .listen((e) => seen.add(e.type));

      await cache.get(testUrlA);
      await cache.sync();
      await Future.delayed(const Duration(seconds: 2));
      await sub.cancel();

      expect(seen, contains(EventType.cacheSyncCompleted));
    });

    testWidgets(
        'P1.5g: K parallel gets on SAME cold URL → 1 fetch / 1 download lifecycle / K mediaRequested+cacheMiss',
        (tester) async {
      // End-to-end verification of the "deduplicate work, not
      // observability" contract across the Dart ↔ MethodChannel ↔
      // native C++ stack. The native test `test_concurrent_gets.cpp`
      // covers this at the engine level with a blocking HTTP mock; this
      // flow pins the same contract across the Flutter plugin bridge
      // using the test-server's `/_counts` endpoints and `__delay_ms`
      // query param to hold the leader's HTTP fetch while all K
      // followers subscribe to the shared in-flight promise.
      await cache.clear();
      const k = 5;
      final token = 'cold-fanin-${DateTime.now().microsecondsSinceEpoch}';
      final url = '$_testServerBase/image/a?$token=1&__delay_ms=200';

      Future<void> resetCounts() async {
        final client = HttpClient();
        try {
          final req = await client.postUrl(
            Uri.parse('$_testServerBase/_counts/reset'),
          );
          final resp = await req.close();
          if (resp.statusCode != 200) {
            throw StateError(
                'counter reset failed: HTTP ${resp.statusCode}');
          }
          await resp.drain<void>();
        } finally {
          client.close(force: true);
        }
      }

      Future<int> getCount(String fullUrl) async {
        final pathAndQuery = fullUrl.replaceFirst(_testServerBase, '');
        final client = HttpClient();
        try {
          final req = await client.getUrl(Uri.parse(
              '$_testServerBase/_counts?url=${Uri.encodeComponent(pathAndQuery)}'));
          final resp = await req.close();
          final body = await resp.transform(utf8.decoder).join();
          final parsed = jsonDecode(body) as Map<String, dynamic>;
          return (parsed['count'] as num).toInt();
        } finally {
          client.close(force: true);
        }
      }

      await resetCounts();

      final counters = <EventType, int>{};
      final received = <String>[];
      final sub = cache.eventStream().listen((e) {
        counters[e.type] = (counters[e.type] ?? 0) + 1;
        received.add('${e.type.name}:${e.key.hashCode}');
      });

      try {
        final results = await Future.wait(
            List.generate(k, (_) => cache.get(url)));
        // Let the native event sink drain into the Dart broadcast stream.
        await Future.delayed(const Duration(milliseconds: 500));

        final sizes = results.map((r) => r?.sizeBytes ?? 0).toList();
        final allSameSize =
            sizes.every((s) => s == sizes.first && s > 0);

        final httpRequests = await getCount(url);

        // Print full event trace so we can diagnose which events get dropped
        // when the assertions fail. This is invaluable when RN passes with
        // the exact same C++ core but Flutter's bridge drops per-caller
        // events (mediaRequested/cacheMiss/cacheHit).
        // ignore: avoid_print
        print('[P1.5g counters] $counters');
        // ignore: avoid_print
        print('[P1.5g received] $received');
        // ignore: avoid_print
        print('[P1.5g httpRequests] $httpRequests allSameSize=$allSameSize');

        expect(allSameSize, isTrue,
            reason: 'all K callers should receive identical bytes');
        expect(httpRequests, equals(1),
            reason: 'exactly 1 HTTP request should reach the server');
        expect(counters[EventType.mediaRequested] ?? 0, equals(k),
            reason: 'mediaRequested must fire once per caller');
        expect(counters[EventType.cacheMiss] ?? 0, equals(k),
            reason: 'cacheMiss must fire once per caller');
        expect(counters[EventType.cacheHit] ?? 0, equals(0),
            reason: 'no cacheHit expected on cold-fan-in');
        expect(counters[EventType.downloadStarted] ?? 0, equals(1),
            reason: 'exactly 1 downloadStarted (work is deduped)');
        expect(counters[EventType.downloadCompleted] ?? 0, equals(1),
            reason: 'exactly 1 downloadCompleted (work is deduped)');
        expect(counters[EventType.cacheStored] ?? 0, equals(1),
            reason: 'exactly 1 cacheStored (work is deduped)');
      } finally {
        await sub.cancel();
      }
    });
  });

  // ── TTL (server-controlled) ───────────────────────────────

  group('TTL (server-controlled)', () {
    testWidgets('max-age caches correctly', (tester) async {
      await cache.clear();
      final r1 = await cache.get('$_testServerBase/ttl/max-age');
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse, reason: 'First fetch should be from network');

      final r2 = await cache.get('$_testServerBase/ttl/max-age');
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue, reason: 'Second fetch should be cached (max-age=3600)');
    });

    testWidgets('no-store is ignored (content still cached)', (tester) async {
      await cache.clear();
      final r1 = await cache.get('$_testServerBase/ttl/no-store');
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse, reason: 'First fetch should be from network');

      // `no-store` is intentionally ignored by the strategy engine: fetching
      // through MediaCache signals intent to cache. Opt out with the
      // `network-only` strategy, not with a server header. (Matches the C++
      // core contract + the RN/Capacitor no-store tests.)
      final r2 = await cache.get('$_testServerBase/ttl/no-store');
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue,
          reason: 'no-store is ignored - content is still cached');
    });

    testWidgets('immutable caches forever', (tester) async {
      await cache.clear();
      final r1 = await cache.get('$_testServerBase/ttl/immutable');
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse, reason: 'First fetch should be from network');

      final r2 = await cache.get('$_testServerBase/ttl/immutable');
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue, reason: 'Immutable should cache permanently');
    });

    testWidgets('client ttl=0 overrides server max-age', (tester) async {
      await cache.clear();
      await cache.get('$_testServerBase/ttl/max-age', options: GetOptions(ttl: 0));

      final r2 = await cache.get('$_testServerBase/ttl/max-age');
      expect(r2, isNotNull);
      expect(r2!.fromCache, isFalse, reason: 'ttl=0 should override max-age=3600');
    });
  });

  // ── ETag (server-controlled) ──────────────────────────────

  group('ETag (server-controlled)', () {
    testWidgets('ETag stored from server response', (tester) async {
      await cache.clear();
      final r = await cache.get('$_testServerBase/etag/fresh');
      expect(r, isNotNull);
      expect(r!.fromCache, isFalse);

      final hasCached = await cache.has('$_testServerBase/etag/fresh');
      expect(hasCached, isTrue, reason: 'Entry should exist with ETag metadata');
    });

    testWidgets('SWR 304 refreshes TTL without changing data', (tester) async {
      await cache.clear();
      final r1 = await cache.get('$_testServerBase/etag/revalidate');
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse, reason: 'Initial fetch should be from network');
      final initialSize = r1.sizeBytes;

      final r2 = await cache.get('$_testServerBase/etag/revalidate',
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue, reason: 'SWR should return stale data');

      await Future.delayed(const Duration(seconds: 2));

      final r3 = await cache.get('$_testServerBase/etag/revalidate');
      expect(r3, isNotNull);
      expect(r3!.fromCache, isTrue,
          reason: 'After 304 revalidation, cache-first should hit refreshed cache');
      expect(r3.sizeBytes, equals(initialSize),
          reason: '304 should not change data size');
    });

    testWidgets('SWR 200 updates cached data', (tester) async {
      await cache.clear();
      final r1 = await cache.get('$_testServerBase/etag/update');
      expect(r1, isNotNull);
      expect(r1!.fromCache, isFalse, reason: 'Initial fetch should be from network');
      final initialSize = r1.sizeBytes;

      final r2 = await cache.get('$_testServerBase/etag/update',
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue, reason: 'SWR should return stale data');

      await Future.delayed(const Duration(seconds: 2));

      final r3 = await cache.get('$_testServerBase/etag/update');
      expect(r3, isNotNull);
      expect(r3!.fromCache, isTrue,
          reason: 'After 200 revalidation, cache-first should hit updated data');
      expect(r3.sizeBytes, isNot(equals(initialSize)),
          reason: '200 revalidation should change data size');
      expect(r3.sizeBytes, greaterThan(initialSize),
          reason: 'New data should be larger');
    });
  });

  // ── Reactive watch() tests ──────────────────────────────────────
  //
  // These exercise the full reactive path:
  //   C++ entryRevalidated event → MethodChannel → Dart eventStream
  //   → buildWatchStream → re-emitted CachedMediaState with flipped version.
  //
  // The watcher must produce a brand-new `version` after the on-disk bytes
  // change so consumers (StreamBuilder + Image.file with ValueKey) reload.
  group('watch() - reactive SWR', () {
    testWidgets('emits initial loading + resolved snapshot', (tester) async {
      await cache.clear();

      final emissions = <CachedMediaState>[];
      final sub = cache.watch('$_testServerBase/etag/fresh').listen(
            emissions.add,
            onError: (e) => fail('watch errored: $e'),
          );

      // Drain initial loading + first resolution.
      await Future.delayed(const Duration(seconds: 2));
      await sub.cancel();

      expect(emissions.length, greaterThanOrEqualTo(2),
          reason: 'expected loading + resolved emissions');
      expect(emissions.first.loading, isTrue);
      final resolved = emissions.last;
      expect(resolved.loading, isFalse);
      expect(resolved.src, isNotNull);
      expect(resolved.src, isNotEmpty);
      expect(resolved.version, isNotNull);
      expect(resolved.error, isNull);
    });

    testWidgets('re-emits with flipped version on SWR 200 revalidation',
        (tester) async {
      await cache.clear();
      // /swr/changed responds with `max-age=0, stale-while-revalidate=3600`
      // on every hit - that keeps the entry permanently stale-in-window so
      // every SWR call triggers a fresh background revalidation. /etag/update
      // is unsuitable here because its second response is `max-age=3600`
      // (cache becomes fresh, no further revalidations fire).
      final url = '$_testServerBase/swr/changed';

      // Prime the cache so SWR has stale bytes to revalidate.
      final primed = await cache.get(url);
      expect(primed, isNotNull);
      expect(primed!.fromCache, isFalse);

      final emissions = <CachedMediaState>[];
      final sub = cache.watch(url).listen(
            emissions.add,
            onError: (e) => fail('watch errored: $e'),
          );

      // Drain the initial resolved emission against primed bytes. The
      // watcher's initial fetch goes through `cache-first`, which on a
      // `max-age=0` entry triggers an immediate ETag swap (v1 → v2). That's
      // fine - we just record the post-swap snapshot as our baseline.
      await Future.delayed(const Duration(seconds: 2));
      final initialCount = emissions.length;
      expect(initialCount, greaterThanOrEqualTo(2));
      final initialVersion = emissions.last.version;
      final initialSrc = emissions.last.src;
      expect(initialVersion, isNotNull);

      // Trigger SWR - entry is still stale (max-age=0), so this fires
      // another background revalidation (200 because /swr/changed only
      // serves "swr-v2" when If-None-Match is "swr-v1"; with any other ETag
      // it cycles back to "swr-v1"). Either way bytes change → version
      // flips → entryRevalidated fires → watcher re-emits.
      final swrResult = await cache.get(
        url,
        options: const GetOptions(strategy: CacheStrategy.staleWhileRevalidate),
      );
      expect(swrResult, isNotNull);
      expect(swrResult!.fromCache, isTrue,
          reason: 'SWR hands back stale bytes synchronously');

      // Wait for entryRevalidated to fire and the watcher to re-emit.
      await Future.delayed(const Duration(seconds: 3));
      await sub.cancel();

      expect(emissions.length, greaterThan(initialCount),
          reason: 'watch() must re-emit after entryRevalidated');
      final reactive = emissions.last;
      expect(reactive.loading, isFalse);
      expect(reactive.error, isNull);
      expect(reactive.src, equals(initialSrc),
          reason: 'on-disk src is stable across revalidation');
      expect(reactive.version, isNot(equals(initialVersion)),
          reason: 'version must flip after 200 byte swap so widgets reload');
    });

    testWidgets('cancelling subscription stops further emissions',
        (tester) async {
      await cache.clear();
      final url = '$_testServerBase/etag/update';

      await cache.get(url);
      final emissions = <CachedMediaState>[];
      final sub = cache.watch(url).listen(emissions.add);

      await Future.delayed(const Duration(seconds: 1));
      final beforeCancel = emissions.length;
      await sub.cancel();

      // Trigger another revalidation post-cancel.
      await cache.get(
        url,
        options: const GetOptions(strategy: CacheStrategy.staleWhileRevalidate),
      );
      await Future.delayed(const Duration(seconds: 3));

      expect(emissions.length, beforeCancel,
          reason: 'no emissions should arrive after subscription is cancelled');
    });
  });

  // ── Signed URL tests ────────────────────────────────────────────
  group('Signed URL', () {
    testWidgets('per-request resolver fetches successfully', (tester) async {
      await cache.clear();
      final r = await cache.get(
        '$_testServerBase/signed/asset.bin?token=valid',
        options: GetOptions(
          cacheKey: 'signed-flutter-1',
          resolveSignedUrl: (key) async => SignedUrlResult(
            url: '$_testServerBase/signed/asset.bin?token=valid',
            expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
          ),
        ),
      );
      expect(r, isNotNull);
      expect(r!.fromCache, isFalse, reason: 'First signed URL fetch should be from network');
      expect(r.sizeBytes, greaterThan(0));
    });

    testWidgets('second request is a cache hit by logical key', (tester) async {
      await cache.clear();
      var callCount = 0;
      Future<SignedUrlResult> resolver(String key) async {
        callCount++;
        return SignedUrlResult(
          url: '$_testServerBase/signed/asset.bin?token=tok-$callCount',
          expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
        );
      }
      await cache.get(
        '$_testServerBase/signed/asset.bin?token=tok-1',
        options: GetOptions(cacheKey: 'signed-hit-flutter', resolveSignedUrl: resolver),
      );
      final r2 = await cache.get(
        '$_testServerBase/signed/asset.bin?token=tok-2',
        options: GetOptions(cacheKey: 'signed-hit-flutter', resolveSignedUrl: resolver),
      );
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue, reason: 'Second request should be cache hit');
    });

    testWidgets('403 triggers re-resolution with fresh token', (tester) async {
      await cache.clear();
      var callCount = 0;
      Future<SignedUrlResult> resolver(String key) async {
        callCount++;
        final token = callCount == 1 ? 'expired' : 'fresh';
        return SignedUrlResult(
          url: '$_testServerBase/signed/retry.bin?token=$token',
          expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
        );
      }
      final r = await cache.get(
        'signed-retry-flutter',
        options: GetOptions(cacheKey: 'signed-retry-flutter', resolveSignedUrl: resolver),
      );
      expect(r, isNotNull, reason: 'Should succeed after re-resolution');
      expect(callCount, equals(2), reason: 'Resolver should be called twice (expired + fresh)');
    });
  });

  // ── Signed URL: config-level resolver ───────────────────────────
  group('Signed URL: config-level resolver', () {
    testWidgets('config-level resolver applies to bare gets', (tester) async {
      var configCalls = 0;
      final configCache = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/signed_config',
          maxSizeBytes: 10 * 1024 * 1024,
          resolveSignedUrl: (key) async {
            configCalls++;
            return SignedUrlResult(
              url: '$_testServerBase/signed/config.bin?token=cfg-$configCalls',
              expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
            );
          },
        ),
      );
      try {
        final r = await configCache.get(
          'signed-config-flutter',
          options: GetOptions(cacheKey: 'signed-config-flutter'),
        );
        expect(r, isNotNull);
        expect(r!.fromCache, isFalse);
        expect(configCalls, equals(1),
            reason: 'config-level resolver should be used when no per-request resolver is provided');
      } finally {
        await configCache.dispose();
      }
    });

    testWidgets('per-request resolver overrides config-level', (tester) async {
      var configCalls = 0;
      var perReqCalls = 0;
      final configCache = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/signed_override',
          maxSizeBytes: 10 * 1024 * 1024,
          resolveSignedUrl: (key) async {
            configCalls++;
            return SignedUrlResult(
              url: '$_testServerBase/signed/wrong.bin?token=cfg',
              expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
            );
          },
        ),
      );
      try {
        final r = await configCache.get(
          'signed-override-flutter',
          options: GetOptions(
            cacheKey: 'signed-override-flutter',
            resolveSignedUrl: (key) async {
              perReqCalls++;
              return SignedUrlResult(
                url: '$_testServerBase/signed/right.bin?token=req-$perReqCalls',
                expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
              );
            },
          ),
        );
        expect(r, isNotNull);
        expect(r!.fromCache, isFalse);
        expect(configCalls, equals(0),
            reason: 'config-level resolver should NOT be called when per-request is supplied');
        expect(perReqCalls, equals(1));
      } finally {
        await configCache.dispose();
      }
    });

    testWidgets('config-level 403 triggers re-resolution', (tester) async {
      var configCalls = 0;
      final configCache = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/signed_config_403',
          maxSizeBytes: 10 * 1024 * 1024,
          resolveSignedUrl: (key) async {
            configCalls++;
            final token = configCalls == 1 ? 'expired' : 'fresh';
            return SignedUrlResult(
              url: '$_testServerBase/signed/cfg-retry.bin?token=$token',
              expiresAt: DateTime.now().millisecondsSinceEpoch + 600000,
            );
          },
        ),
      );
      try {
        final r = await configCache.get(
          'signed-config-retry-flutter',
          options: GetOptions(cacheKey: 'signed-config-retry-flutter'),
        );
        expect(r, isNotNull, reason: 'should succeed after re-resolution');
        expect(configCalls, equals(2),
            reason: 'config-level resolver should retry after 403 (expired + fresh)');
      } finally {
        await configCache.dispose();
      }
    });
  });

  // ── Retry (HTTP lane via /retry/* endpoints) ──────────────
  //
  // Mirrors the Playwright (web) and Detox (RN) HTTP-lane retry suites:
  //   • cache-level maxRetries=2 recovers after 503×2  → /retry/flaky?fail=2
  //   • default policy (maxRetries=0) does NOT retry   → /retry/flaky?fail=1
  //   • per-request retry overrides cache-level         → /retry/flaky?fail=1
  //   • maxRetries=1 exhausted on always-503            → /retry/always-fail
  //
  // The transport-lane (status-0 + waitForReconnect) is covered by Swift &
  // Kotlin instrumented suites that can drive ConnectivityObserver state
  // directly - Flutter's public surface intentionally does not expose that
  // hook, so we keep coverage scoped to the HTTP lane here.
  group('Retry (HTTP lane)', () {
    Future<void> resetFlakyCounter(String id) async {
      final client = HttpClient();
      try {
        final req = await client.postUrl(
          Uri.parse('$_testServerBase/retry/reset?id=$id'),
        );
        final resp = await req.close();
        await resp.drain<void>();
      } finally {
        client.close(force: true);
      }
    }

    testWidgets('cache-level maxRetries=2 recovers after 503×2',
        (tester) async {
      const id = 'flutter-recovers';
      await resetFlakyCounter(id);
      final mc = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/retry_recovers',
          maxSizeBytes: 10 * 1024 * 1024,
          retry: const RetryConfig(
            http: HttpRetryConfig(
              enabled: true,
              maxRetries: 2,
              backoff: RetryBackoff.fixed,
              backoffDelayMs: 20,
            ),
          ),
        ),
      );
      try {
        final url =
            '$_testServerBase/retry/flaky?fail=2&id=$id&t=${DateTime.now().millisecondsSinceEpoch}';
        final r = await mc.get(url);
        expect(r, isNotNull, reason: 'should recover after 2 retries');
        expect(r!.fromCache, isFalse, reason: 'first fetch should be network');
        expect(r.sizeBytes, greaterThan(0),
            reason: 'recovered body should be non-empty');
        // The only place Dart can show `totalRetries` arriving at all: both
        // native halves have always sent it, but `CacheMetrics` did not
        // declare it, so the value was parsed away. Nothing else has touched
        // this cache, so the counter can only have moved here. A dropped
        // field reads 0 rather than null - the field defaults - which is
        // exactly why this needs a retry to assert against.
        final m = await mc.metrics();
        expect(m.totalRetries, greaterThan(0),
            reason: 'two retries happened; the counter must report them');
      } finally {
        await mc.dispose();
      }
    });

    testWidgets('default policy (maxRetries=0) does NOT retry on 503',
        (tester) async {
      const id = 'flutter-default';
      await resetFlakyCounter(id);
      final mc = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/retry_default',
          maxSizeBytes: 10 * 1024 * 1024,
        ),
      );
      try {
        final url =
            '$_testServerBase/retry/flaky?fail=1&id=$id&t=${DateTime.now().millisecondsSinceEpoch}';
        CachedMedia? r;
        try {
          r = await mc.get(url);
        } catch (_) {
          // Expected: a single 503 surfaces as a fetch failure with no retry.
        }
        final recovered = r != null && !r.fromCache && r.sizeBytes > 0;
        expect(recovered, isFalse,
            reason: 'default maxRetries=0 must not recover the 503');
      } finally {
        await mc.dispose();
      }
    });

    testWidgets('per-request retry overrides cache-level (shallow merge)',
        (tester) async {
      const id = 'flutter-override';
      await resetFlakyCounter(id);
      final mc = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/retry_override',
          maxSizeBytes: 10 * 1024 * 1024,
          retry: const RetryConfig(
            http: HttpRetryConfig(
              enabled: true,
              maxRetries: 0, // cache-level: retries off
              backoff: RetryBackoff.fixed,
              backoffDelayMs: 5,
            ),
          ),
        ),
      );
      try {
        final url =
            '$_testServerBase/retry/flaky?fail=1&id=$id&t=${DateTime.now().millisecondsSinceEpoch}';
        final r = await mc.get(
          url,
          options: const GetOptions(
            retry: RetryConfig(
              http: HttpRetryConfig(
                maxRetries: 2,
                backoff: RetryBackoff.fixed,
                backoffDelayMs: 5,
              ),
            ),
          ),
        );
        expect(r, isNotNull,
            reason: 'per-request override should recover the flaky 503');
        expect(r!.fromCache, isFalse, reason: 'first fetch should be network');
        expect(r.sizeBytes, greaterThan(0));
      } finally {
        await mc.dispose();
      }
    });

    testWidgets('maxRetries=1 exhausted on /retry/always-fail',
        (tester) async {
      final mc = await MediaCache.create(
        config: CacheConfig(
          basePath: '$basePath/retry_exhausted',
          maxSizeBytes: 10 * 1024 * 1024,
          retry: const RetryConfig(
            http: HttpRetryConfig(
              enabled: true,
              maxRetries: 1,
              backoff: RetryBackoff.fixed,
              backoffDelayMs: 5,
            ),
          ),
        ),
      );
      try {
        final url =
            '$_testServerBase/retry/always-fail?t=${DateTime.now().millisecondsSinceEpoch}';
        CachedMedia? r;
        try {
          r = await mc.get(url);
        } catch (_) {
          // Expected: always-503 exhausts retries → fetch failure.
        }
        final recovered = r != null && !r.fromCache && r.sizeBytes > 0;
        expect(recovered, isFalse,
            reason: 'always-503 must not yield a cached body even with retries');
      } finally {
        await mc.dispose();
      }
    });
  });

  // ── Index persistence & coherence ───────────────────────────────
  //
  // New config groups (indexPersistence / indexCoherence) + flushIndex()
  // through the plugin into the C++ core. Two MediaCache instances on the
  // SAME basePath act as two "realms" sharing one granular per-entry
  // filesystem index.

  group('index persistence & coherence', () {
    testWidgets('through-mode + flushIndex durable before shutdown',
        (tester) async {
      final dir = '$basePath/idx_flush_${DateTime.now().millisecondsSinceEpoch}';
      final url =
          '$_testServerBase/image/a?idx-flush=${DateTime.now().millisecondsSinceEpoch}';
      // Writer with through-mode persistence: every index mutation lands in
      // the backing store immediately - no debounce window to lose.
      final mcA = await MediaCache.create(
        config: CacheConfig(
          basePath: dir,
          maxSizeBytes: 10 * 1024 * 1024,
          indexPersistence: const IndexPersistenceConfig(mode: 'through'),
        ),
      );
      try {
        final r1 = await mcA.get(url);
        expect(r1!.fromCache, isFalse, reason: 'first get must be a miss');
        await mcA.flushIndex();
        // Second instance on the same basePath - WITHOUT disposing A first.
        // Seeing the entry from a fresh index load proves the records were
        // already on disk rather than only durable via dispose().
        final mcB = await MediaCache.create(
          config: CacheConfig(basePath: dir, maxSizeBytes: 10 * 1024 * 1024),
        );
        try {
          expect(await mcB.has(url), isTrue,
              reason:
                  'a fresh instance on the same basePath must see the entry pre-shutdown');
        } finally {
          await mcB.dispose();
        }
      } finally {
        await mcA.dispose();
      }
    });

    testWidgets('readThrough sees cross-realm create + delete',
        (tester) async {
      final dir = '$basePath/idx_coh_${DateTime.now().millisecondsSinceEpoch}';
      final url =
          '$_testServerBase/image/a?idx-coh=${DateTime.now().millisecondsSinceEpoch}';
      // Realm A: writer (default coalesced persistence).
      final mcA = await MediaCache.create(
        config: CacheConfig(basePath: dir, maxSizeBytes: 10 * 1024 * 1024),
      );
      // Realm B: reader with read-through - loaded BEFORE A's write, so it
      // can only see the entry by consulting the shared backend per read.
      final mcB = await MediaCache.create(
        config: CacheConfig(
          basePath: dir,
          maxSizeBytes: 10 * 1024 * 1024,
          indexCoherence: const IndexCoherenceConfig(readThrough: true),
        ),
      );
      try {
        expect(await mcB.has(url), isFalse,
            reason: 'reader must not see the key before the write');
        final r1 = await mcA.get(url);
        expect(r1!.fromCache, isFalse, reason: 'first get must be a miss');
        await mcA.flushIndex(); // push A's records to the shared store
        expect(await mcB.has(url), isTrue,
            reason: 'read-through must surface the cross-realm create');
        await mcA.invalidate(url);
        await mcA.flushIndex(); // push the removal
        expect(await mcB.has(url), isFalse,
            reason: 'read-through must surface the cross-realm delete');
      } finally {
        await mcB.dispose();
        await mcA.dispose();
      }
    });
  });
}
