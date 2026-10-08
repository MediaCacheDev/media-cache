/// End-to-end plugin tests for test-app-flutter.
///
/// Mirrors test-app-ios (DemoPluginsE2ETests.swift), test-app-android
/// (PluginE2ETest.kt) and test-app-rn (cache-integration.test.ts):
/// a user-authored C++ `CachePlugin` subclass is dropped into the app
/// target via the shared `tester-plugins/` source tree, its
/// `__attribute__((constructor))` fires at process launch, and from
/// Dart we use `CachePluginConfig(type: "...", config: {...})` exactly
/// the way a real consumer would.
///
/// Also verifies the **zero bridge-crossing** policy for plugin data:
/// every hook runs inside libmediacache and only the factory type name
/// + scalar config map cross the platform channel once at
/// `MediaCache.create`. Counters are queried out-of-band via a
/// dedicated `dev.mediacache.demo.flutter/plugin_counters` channel.
///
/// Run with:
///   flutter test integration_test/plugins_test.dart -d <device_id>
library plugins_test;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_demo/demo_plugin_counters.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_plugin_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  setUp(() async {
    await DemoPluginCounters.reset();
  });

  Future<MediaCache> makeCache({
    required List<CachePluginConfig> plugins,
    int maxSizeBytes = 10 * 1024 * 1024,
  }) async {
    final runDir =
        '$basePath/${DateTime.now().microsecondsSinceEpoch}-${plugins.map((p) => p.type).join("_")}';
    return MediaCache.create(
      CacheConfig(
        basePath: runDir,
        maxSizeBytes: maxSizeBytes,
        ttl: -1,
        logLevel: LogLevel.debug,
        plugins: plugins,
      ),
    );
  }

  // ── Sanity: library loaded + factories registered ───────────────────

  testWidgets('DemoPlugins library loaded + 4 factories registered',
      (tester) async {
    expect(
      await DemoPluginCounters.pluginsLoaded(),
      isTrue,
      reason:
          'libtester_plugins.so/DemoPlugins.a not linked; __attribute__((constructor)) did not run',
    );

    // A cache that registers all four factories will fail to construct
    // if any of them is missing from the C++ registry. Success here is
    // structural proof that every tester factory is reachable.
    final cache = await makeCache(plugins: [
      const CachePluginConfig('size-guard', {'maxBytes': 1024 * 1024}),
      const CachePluginConfig('hook-counter'),
      const CachePluginConfig('key-prefix', {'prefix': 'demo/'}),
      const CachePluginConfig('evict-veto', {'protectedPrefix': 'pinned/'}),
    ]);
    await cache.dispose();
  });

  // ── Size guard (cacheWillWrite observes or rejects) ─────────────────
  //
  // The shared test server's images are 20-30 KB: 1 MB lets image/a through,
  // 1 KB rejects it.

  testWidgets('size-guard: caches a body within the limit, unmodified',
      (tester) async {
    final cache = await makeCache(plugins: [
      const CachePluginConfig('size-guard', {'maxBytes': 1024 * 1024}),
      const CachePluginConfig('hook-counter'),
    ]);
    addTearDown(cache.dispose);

    final url = '$_testServerBase/image/a';

    // Miss: cacheWillWrite fires and accepts. cacheWillRead must NOT fire
    // on a miss.
    final first = await cache.get(url);
    expect(first, isNotNull);
    expect(first!.fromCache, isFalse);
    final fetched = await first.data();
    expect(await DemoPluginCounters.getCounter('cacheWillWrite'), 1);
    expect(await DemoPluginCounters.getCounter('cacheWillRead'), 0);

    // Hit: cacheWillRead fires, and the stored bytes are the response's -
    // the hooks never modify the file.
    final second = await cache.get(url);
    expect(second, isNotNull);
    expect(second!.fromCache, isTrue);
    expect(await second.data(), fetched);
    expect(await DemoPluginCounters.getCounter('cacheWillWrite'), 1);
    expect(await DemoPluginCounters.getCounter('cacheWillRead'), 1);
    expect(await DemoPluginCounters.getCounter('requestWillStart'), 2);
  });

  testWidgets('size-guard: rejects a body over the limit and caches nothing',
      (tester) async {
    // hook-counter first: a hook that throws stops the ones after it.
    final cache = await makeCache(plugins: [
      const CachePluginConfig('hook-counter'),
      const CachePluginConfig('size-guard', {'maxBytes': 1024}),
    ]);
    addTearDown(cache.dispose);

    final url = '$_testServerBase/image/a';

    for (var attempt = 1; attempt <= 2; attempt++) {
      await expectLater(cache.get(url), throwsA(isA<MediaCacheException>()),
          reason: 'get #$attempt should fail: the body is over maxBytes');
    }

    // Both gets downloaded and were rejected: had the first been cached,
    // the second would have been a hit (a read, not a second write).
    expect(await DemoPluginCounters.getCounter('cacheWillWrite'), 2);
    expect(await DemoPluginCounters.getCounter('cacheWillRead'), 0);
    expect(await cache.listAll(), isEmpty,
        reason: 'a rejected download must not be cached');
  });

  // ── Key-prefix (cacheKeyWillResolve) ────────────────────────────────

  testWidgets('key-prefix: rewrites cache key through cacheKeyWillResolve',
      (tester) async {
    final cache = await makeCache(plugins: [
      const CachePluginConfig('key-prefix', {'prefix': 'demo/'}),
      const CachePluginConfig('hook-counter'),
    ]);
    addTearDown(cache.dispose);

    final result = await cache.get('$_testServerBase/image/b');
    expect(result, isNotNull);
    expect(
      result!.cacheKey.startsWith('demo/'),
      isTrue,
      reason:
          "expected key to start with 'demo/' but got '${result.cacheKey}'",
    );
    expect(
      await DemoPluginCounters.getCounter('cacheKeyWillResolve'),
      greaterThanOrEqualTo(1),
    );
    expect(await cache.has(result.cacheKey), isTrue);
  });

  // ── Eviction veto (cacheWillEvict) ──────────────────────────────────

  testWidgets('evict-veto: protects configured keys from eviction',
      (tester) async {
    // Sized so a 4th entry forces eviction of at least one non-pinned
    // key. The shared test server's images are 20/25/30 KB, so 50 KB is
    // tight enough: the 3rd and 4th gets overflow, LRU tries the pinned
    // entries first (vetoed), then evicts free/c before free/d lands.
    final cache = await makeCache(
      maxSizeBytes: 50 * 1024,
      plugins: [
        const CachePluginConfig(
            'evict-veto', {'protectedPrefix': 'pinned/'}),
        const CachePluginConfig('hook-counter'),
      ],
    );
    addTearDown(cache.dispose);

    await cache.get(
      '$_testServerBase/image/a',
      options: const GetOptions(cacheKey: 'pinned/a'),
    );
    await cache.get(
      '$_testServerBase/image/b',
      options: const GetOptions(cacheKey: 'pinned/b'),
    );
    await cache.get(
      '$_testServerBase/image/c',
      options: const GetOptions(cacheKey: 'free/c'),
    );
    // Fourth entry forces eviction.
    await cache.get(
      '$_testServerBase/image/a',
      options: const GetOptions(cacheKey: 'free/d'),
    );

    expect(
      await cache.has('pinned/a'),
      isTrue,
      reason: 'pinned/a should survive eviction',
    );
    expect(
      await cache.has('pinned/b'),
      isTrue,
      reason: 'pinned/b should survive eviction',
    );
    final stillHasFreeC = await cache.has('free/c');
    final stillHasFreeD = await cache.has('free/d');
    expect(
      stillHasFreeC && stillHasFreeD,
      isFalse,
      reason: 'expected at least one free/* key to have been evicted',
    );
    expect(
      await DemoPluginCounters.getCounter('cacheWillEvict'),
      greaterThanOrEqualTo(1),
    );
  });
}
