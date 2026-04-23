/// End-to-end custom eviction-policy tests for test-app-flutter.
///
/// Sibling to plugins_test.dart — exercises the `IEvictionPolicy`
/// factory registry instead of the `CachePlugin` hook path, using the
/// same distribution-faithful shape: Dart `MediaCache.create` with
/// `EvictionPolicyWithConfig(type, config)`, a MethodChannel read-back
/// of counter state, and no Dart-side policy logic.
///
/// Matches test-app-ios DemoEvictionPoliciesE2ETests.swift and
/// test-app-android EvictionPolicyE2ETest.kt — same three scenarios:
/// sanity / priority-prefix behavioral / evict-none behavioral.
///
/// Run with:
///   flutter test integration_test/eviction_policy_test.dart -d <device_id>
library eviction_policy_test;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';
import 'package:media_cache_demo/demo_plugin_counters.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_policy_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  setUp(() async {
    await DemoPluginCounters.resetPolicyCounters();
  });

  Future<MediaCache> makeCache({
    required Object evictionPolicy,
    int maxSizeBytes = 10 * 1024 * 1024,
  }) async {
    final typeHint = evictionPolicy is EvictionPolicyWithConfig
        ? evictionPolicy.type
        : evictionPolicy.toString();
    final runDir =
        '$basePath/${DateTime.now().microsecondsSinceEpoch}-$typeHint';
    return MediaCache.create(
      config: CacheConfig(
        basePath: runDir,
        maxSizeBytes: maxSizeBytes,
        defaultTTL: -1,
        debug: true,
        evictionPolicy: evictionPolicy,
      ),
    );
  }

  // ── Sanity: library loaded + factories registered ───────────────────

  testWidgets('DemoEvictionPolicies library loaded + 3 factories registered',
      (tester) async {
    expect(
      await DemoPluginCounters.policiesLoaded(),
      isTrue,
      reason: 'libtester_plugins / DemoPlugins not linked; '
          '__attribute__((constructor)) in demo_eviction_policies.cpp did not run',
    );

    // A cache that references every factory will fail to construct if
    // any of them is missing from the C++ registry. Success here is
    // structural proof that all three tester factories are reachable.
    for (final type in const ['fifo', 'priority-prefix', 'evict-none']) {
      final cache = await makeCache(
        evictionPolicy: EvictionPolicyWithConfig(type),
      );
      await cache.dispose();
    }
  });

  // ── Priority-prefix: protected entries survive eviction ─────────────

  testWidgets(
      'priority-prefix: protects "pinned/" keys on forced eviction',
      (tester) async {
    // Matches the plugin-side evict-veto sizing: 3 × ~12-30KB images fit
    // but the 4th pushes the budget so a free/* entry must be evicted.
    final cache = await makeCache(
      maxSizeBytes: 50 * 1024,
      evictionPolicy: const EvictionPolicyWithConfig(
        'priority-prefix',
        {'protectedPrefix': 'pinned/'},
      ),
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
    await cache.get(
      '$_testServerBase/image/a',
      options: const GetOptions(cacheKey: 'free/d'),
    );

    expect(await cache.has('pinned/a'), isTrue,
        reason: 'pinned/a should survive eviction');
    expect(await cache.has('pinned/b'), isTrue,
        reason: 'pinned/b should survive eviction');
    final stillHasFreeC = await cache.has('free/c');
    final stillHasFreeD = await cache.has('free/d');
    expect(stillHasFreeC && stillHasFreeD, isFalse,
        reason: 'expected at least one free/* key to have been evicted');

    expect(
      await DemoPluginCounters.policyCreatedCount('priority-prefix'),
      greaterThanOrEqualTo(1),
      reason: 'priority-prefix factory should have been invoked at least once',
    );
    expect(
      await DemoPluginCounters.policyCandidatesCount('priority-prefix'),
      greaterThanOrEqualTo(1),
      reason: 'priority-prefix should have produced a non-empty candidate list',
    );
  });

  // ── Evict-none: engine honours empty candidate list ─────────────────

  testWidgets(
      'evict-none: preserves every entry even past cache budget',
      (tester) async {
    final cache = await makeCache(
      maxSizeBytes: 30 * 1024,
      evictionPolicy: const EvictionPolicyWithConfig('evict-none'),
    );
    addTearDown(cache.dispose);

    await cache.get(
      '$_testServerBase/image/a',
      options: const GetOptions(cacheKey: 'a'),
    );
    await cache.get(
      '$_testServerBase/image/b',
      options: const GetOptions(cacheKey: 'b'),
    );
    await cache.get(
      '$_testServerBase/image/c',
      options: const GetOptions(cacheKey: 'c'),
    );
    await cache.get(
      '$_testServerBase/image/a',
      options: const GetOptions(cacheKey: 'd'),
    );

    // All four must still be there — the engine MUST honour an empty
    // candidate list even when over budget.
    for (final key in const ['a', 'b', 'c', 'd']) {
      expect(
        await cache.has(key),
        isTrue,
        reason: "expected key '$key' to survive (evict-none returned no "
            'candidates)',
      );
    }

    expect(
      await DemoPluginCounters.policyCandidatesCount('evict-none'),
      0,
      reason: 'evict-none must never return a non-empty candidate list',
    );
    expect(
      await DemoPluginCounters.policyCreatedCount('evict-none'),
      greaterThanOrEqualTo(1),
      reason: 'evict-none factory should have been invoked at least once',
    );
  });
}
