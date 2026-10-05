/// End-to-end custom cache-strategy tests for test-app-flutter.
///
/// Sibling to eviction_policy_test.dart - exercises the `ICacheStrategy`
/// factory registry through Dart `CacheStrategy(type, config)`, reading
/// counters back over the MethodChannel. The strategy is
/// `counted-cache-first` from `tester-plugins/demo_strategies.cpp`:
/// cache-first with an `allowNetwork` option (default true). The handled
/// counter tells "refused by the strategy" apart from "never reached it".
///
/// Same scenarios as the RN / Ionic `strategy-custom-*` ops.
///
/// Run with:
///   flutter test integration_test/custom_strategy_test.dart -d <device_id>
library custom_strategy_test;

import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';
import 'package:media_cache_demo/demo_plugin_counters.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

const _type = 'counted-cache-first';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_strategy_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  setUp(() async {
    await DemoPluginCounters.resetStrategyCounters();
  });

  Future<MediaCache> makeCache(List<CacheStrategy> strategies) {
    return MediaCache.create(
      CacheConfig(
        basePath: '$basePath/${DateTime.now().microsecondsSinceEpoch}',
        ttl: -1,
        logLevel: LogLevel.debug,
        strategies: strategies,
      ),
    );
  }

  String uniqueUrl(String tag) =>
      '$_testServerBase/image/a?$tag=${DateTime.now().microsecondsSinceEpoch}';

  /// A refusal surfaces as a null result or an error, depending on the path.
  Future<bool> refused(MediaCache cache, String url, CacheStrategy strategy) async {
    try {
      return await cache.get(url, options: GetOptions(strategy: strategy)) == null;
    } catch (_) {
      return true;
    }
  }

  testWidgets('demo strategy library loaded', (tester) async {
    expect(
      await DemoPluginCounters.strategiesLoaded(),
      isTrue,
      reason: 'libtester_plugins / DemoPlugins not linked; '
          '__attribute__((constructor)) in demo_strategies.cpp did not run',
    );
  });

  testWidgets('a custom type resolves per request and from the stored entry',
      (tester) async {
    final cache = await makeCache(const [CacheStrategy(_type)]);
    addTearDown(cache.dispose);
    final url = uniqueUrl('by-type');

    final first = await cache.get(
      url,
      options: const GetOptions(strategy: CacheStrategy(_type)),
    );
    // No strategy: the entry's stored type picks the strategy again.
    final second = await cache.get(url);

    expect(first?.fromCache, isFalse, reason: 'first get should fetch');
    expect(second?.fromCache, isTrue,
        reason: 'second get should hit through the stored type');
    expect(await DemoPluginCounters.strategyCreatedCount(_type), 1,
        reason: 'only the configured instance should exist');
    expect(await DemoPluginCounters.strategyHandledCount(_type), 2,
        reason: 'both gets should run through the strategy');
  });

  testWidgets("a configured instance's options reach a bare-type request",
      (tester) async {
    final cache = await makeCache(
      const [CacheStrategy(_type, {'allowNetwork': false})],
    );
    addTearDown(cache.dispose);
    final url = uniqueUrl('configured');

    expect(await refused(cache, url, const CacheStrategy(_type)), isTrue,
        reason: 'allowNetwork:false should refuse an uncached URL');
    expect(await cache.has(url), isFalse);
    expect(await DemoPluginCounters.strategyCreatedCount(_type), 1);
    expect(await DemoPluginCounters.strategyHandledCount(_type), 1,
        reason: 'the refusal must come from the strategy, not a lookup failure');
  });

  testWidgets('per-request options build a one-off instance', (tester) async {
    final cache = await makeCache(const [CacheStrategy(_type)]);
    addTearDown(cache.dispose);
    final url = uniqueUrl('request-options');

    expect(
      await refused(cache, url, const CacheStrategy(_type, {'allowNetwork': false})),
      isTrue,
      reason: 'the per-request allowNetwork:false should refuse',
    );
    final after = await cache.get(
      url,
      options: const GetOptions(strategy: CacheStrategy(_type)),
    );

    expect(after?.fromCache, isFalse,
        reason: 'the registered instance should still fetch afterwards');
    expect(await DemoPluginCounters.strategyCreatedCount(_type), 2,
        reason: 'configured instance + one per-request instance');
    expect(await DemoPluginCounters.strategyHandledCount(_type), 2);
  });
}
