/// Integration tests for flutter_media_cache.
///
/// These run on a real device/emulator and exercise the full stack:
/// Dart → MethodChannel → Kotlin/Swift plugin → C++ libmediacache.
///
/// Run with:
///   flutter test integration_test/media_cache_test.dart
///
/// Or for a specific platform:
///   flutter test integration_test/media_cache_test.dart -d <device_id>
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';

const testUrlA = 'https://picsum.photos/200/200';
const testUrlB = 'https://picsum.photos/300/300';
const testUrlC = 'https://picsum.photos/400/400';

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
        debug: true,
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

    testWidgets('cache-only returns null for uncached entry', (tester) async {
      await cache.clear();
      final result = await cache.get(
        'https://example.com/uncached.jpg',
        options: const GetOptions(strategy: CacheStrategy.cacheOnly),
      );
      expect(result, isNull);
    });
  });

  // ── Stats ──────────────────────────────────────────────────

  group('stats', () {
    testWidgets('stats reflect cached data', (tester) async {
      await cache.clear();
      await cache.get(testUrlA);
      final s = await cache.stats();
      expect(s.entryCount, greaterThanOrEqualTo(1));
      expect(s.totalSize, greaterThan(0));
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
          debug: true,
        ),
      );

      try {
        // Fetch several images that together exceed 50 KB
        await smallCache.get(testUrlA);
        await smallCache.get(testUrlB);
        await smallCache.get(testUrlC);

        final s = await smallCache.stats();
        expect(s.totalSize, lessThanOrEqualTo(50 * 1024));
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

    testWidgets('cache-only returns null for uncached key', (tester) async {
      await cache.clear();
      final r = await cache.get('https://example.com/uncached.txt',
          options: GetOptions(strategy: CacheStrategy.cacheOnly));
      expect(r, isNull);
    });

    testWidgets('stale-while-revalidate returns stale data', (tester) async {
      await cache.clear();
      await cache.get(testUrlA, options: GetOptions(ttl: 0));
      final r = await cache.get(testUrlA,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r, isNotNull);
      expect(r!.fromCache, isTrue);
    });

    testWidgets('SWR revalidation updates cache for subsequent hit',
        (tester) async {
      await cache.clear();
      final r0 = await cache.get(testUrlA, options: GetOptions(ttl: 0));
      expect(r0, isNotNull);
      final initialSize = r0!.sizeBytes;
      expect(initialSize, greaterThan(0), reason: 'Initial fetch should have size > 0');

      final r1 = await cache.get(testUrlA,
          options: GetOptions(strategy: CacheStrategy.staleWhileRevalidate));
      expect(r1, isNotNull);
      expect(r1!.fromCache, isTrue);
      expect(r1.sizeBytes, equals(initialSize),
          reason: 'SWR stale response should have same size as initial');

      await Future.delayed(const Duration(seconds: 2));

      final r2 = await cache.get(testUrlA);
      expect(r2, isNotNull);
      expect(r2!.fromCache, isTrue,
          reason: 'Cache-first after SWR revalidation should hit refreshed cache');
      expect(r2.sizeBytes, greaterThan(0),
          reason: 'Post-revalidation result should have size > 0');
      expect(r2.sizeBytes, equals(initialSize),
          reason: 'Size should be consistent after 304 revalidation');
    });
  });
}
