/// Negative caching: remembering that a fetch failed, so the next caller for
/// the same asset is answered from that memory instead of repeating a request
/// whose answer is already known.
///
/// Every assertion here is anchored on the origin's own request counter
/// (`/_counts`), because "was the failure remembered" is only observable as an
/// absence - the request that did not happen. The events are checked too, but
/// an event without the counter would not distinguish suppression from a
/// second fetch that happened to fail the same way.
///
/// The defaults do the work: a 404 is `kDeterministic` in the core, meaning
/// `after: 1` and a five-minute window, so one failure is enough to suppress
/// and no test needs to wait. 401 and 403 are `kNever` - they describe the
/// caller, not the asset, and an app that re-authenticates must not stay
/// broken - which is its own test below.
///
/// Run with:
///   flutter test integration_test/negative_cache_test.dart -d <device_id>
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

/// A path the test server has no route for, so it falls through to its default
/// 404. Unique per call: a remembered failure is keyed by cache key, and these
/// tests must not inherit one from each other.
String _missingUrl() =>
    '$_testServerBase/negative-cache/gone-${DateTime.now().microsecondsSinceEpoch}';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late String basePath;
  MediaCache? cache;

  Future<void> _post(String path) async {
    final client = HttpClient();
    try {
      final req = await client.postUrl(Uri.parse('$_testServerBase$path'));
      final resp = await req.close();
      if (resp.statusCode != 200) {
        throw StateError('POST $path failed: HTTP ${resp.statusCode}');
      }
      await resp.drain<void>();
    } finally {
      client.close(force: true);
    }
  }

  /// How many times the origin was actually asked for [fullUrl].
  Future<int> originHits(String fullUrl) async {
    final pathAndQuery = fullUrl.replaceFirst(_testServerBase, '');
    final client = HttpClient();
    try {
      final req = await client.getUrl(Uri.parse(
          '$_testServerBase/_counts?url=${Uri.encodeComponent(pathAndQuery)}'));
      final resp = await req.close();
      final body = await resp.transform(utf8.decoder).join();
      return ((jsonDecode(body) as Map<String, dynamic>)['count'] as num)
          .toInt();
    } finally {
      client.close(force: true);
    }
  }

  Future<MediaCache> newCache({NegativeCacheConfig? negativeCache}) async {
    final c = await MediaCache.create(
      config: CacheConfig(
        basePath: basePath,
        maxSizeBytes: 20 * 1024 * 1024,
        logLevel: LogLevel.debug,
        negativeCache: negativeCache,
      ),
    );
    await c.clear();
    return c;
  }

  /// A `get` that is expected not to produce an entry. Returns whatever the
  /// SDK used to say no - an exception or a null - so a test can assert the
  /// request was refused without pinning which of the two it was.
  Future<Object?> failingGet(MediaCache c, String url,
      {GetOptions? options}) async {
    try {
      final media = await c.get(url, options: options);
      return media == null ? 'null' : null;
    } catch (e) {
      return e;
    }
  }

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_negative_cache_test';
    final testDir = Directory(basePath);
    if (testDir.existsSync()) testDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await _post('/_counts/reset');
  });

  tearDown(() async {
    await cache?.dispose();
    cache = null;
  });

  group('Negative cache', () {
    testWidgets('off by default - every caller gets its own 404',
        (tester) async {
      // The feature is opt-in, so an SDK that suddenly started suppressing
      // would be a breaking change for anyone relying on retry-by-refetch.
      cache = await newCache();
      final url = _missingUrl();

      expect(await failingGet(cache!, url), isNotNull);
      expect(await failingGet(cache!, url), isNotNull);

      expect(await originHits(url), 2,
          reason: 'with no negativeCache config both gets must reach origin');
    });

    testWidgets('a remembered 404 suppresses the next fetch', (tester) async {
      cache = await newCache(
          negativeCache: const NegativeCacheConfig(enabled: true));
      final url = _missingUrl();

      final events = <CacheEvent>[];
      final sub = cache!.eventStream().listen(events.add);
      addTearDown(sub.cancel);

      expect(await failingGet(cache!, url), isNotNull);
      expect(await originHits(url), 1);

      // Second caller: answered from the record, so the origin is untouched.
      expect(await failingGet(cache!, url), isNotNull);
      expect(await originHits(url), 1,
          reason: 'the second get must be answered from the remembered '
              'failure, not from a new request');

      final remembered =
          events.where((e) => e.type == EventType.failureRemembered).toList();
      expect(remembered, isNotEmpty,
          reason: 'recording a failure must be observable');
      expect(remembered.first.httpStatus, 404);
      // 404 is `after: 1`, so the very first failure already opens a window
      // rather than only counting toward a threshold.
      expect(remembered.first.suppressUntil, greaterThan(0));
      expect(remembered.first.consecutiveFailures, greaterThan(0));

      final suppressed =
          events.where((e) => e.type == EventType.fetchSuppressed).toList();
      expect(suppressed, isNotEmpty,
          reason: 'answering from a remembered failure must be observable');
      expect(suppressed.first.httpStatus, 404);
      expect(suppressed.first.reason, isNotNull,
          reason: 'the suppressed request must carry the remembered reason');

      // Same facts read back off the record, which is the other half of the
      // contract: the events are the notification, this is the state.
      final record = await cache!.getFailure(url);
      expect(record, isNotNull, reason: 'the failure must be queryable');
      expect(record!.status, 404);
      expect(record.reason, isNotEmpty);
      // 404 is `after: 1`, so the very first failure already opens a window
      // rather than only counting toward a threshold.
      expect(record.suppressUntil, greaterThan(0));
      expect(record.suppressedHits, greaterThan(0),
          reason: 'the suppressed second get must be counted on the record');
    });

    testWidgets('consult: false records without suppressing', (tester) async {
      // The rollout mode: you can see what would have been suppressed before
      // letting it suppress anything.
      cache = await newCache(
        negativeCache: const NegativeCacheConfig(enabled: true, consult: false),
      );
      final url = _missingUrl();

      final events = <CacheEvent>[];
      final sub = cache!.eventStream().listen(events.add);
      addTearDown(sub.cancel);

      expect(await failingGet(cache!, url), isNotNull);
      expect(await failingGet(cache!, url), isNotNull);

      expect(await originHits(url), 2,
          reason: 'consult: false must not suppress anything');
      expect(events.where((e) => e.type == EventType.failureRemembered),
          isNotEmpty,
          reason: 'consult: false still records');
      expect(events.where((e) => e.type == EventType.fetchSuppressed), isEmpty,
          reason: 'consult: false must never answer from a record');
    });

    testWidgets('clearFailure lets the next caller through', (tester) async {
      cache = await newCache(
          negativeCache: const NegativeCacheConfig(enabled: true));
      final url = _missingUrl();

      final events = <CacheEvent>[];
      final sub = cache!.eventStream().listen(events.add);
      addTearDown(sub.cancel);

      await failingGet(cache!, url);
      await failingGet(cache!, url);
      expect(await originHits(url), 1);

      expect(await cache!.clearFailure(url), isTrue,
          reason: 'clearFailure reports whether it dropped a record');

      await failingGet(cache!, url);
      expect(await originHits(url), 2,
          reason: 'clearing the record must restore the request');
      expect(events.where((e) => e.type == EventType.failureCleared), isNotEmpty,
          reason: 'dropping a record must be observable');
    });

    testWidgets('clearFailures drops every record', (tester) async {
      cache = await newCache(
          negativeCache: const NegativeCacheConfig(enabled: true));
      final a = _missingUrl();
      final b = _missingUrl();

      await failingGet(cache!, a);
      await failingGet(cache!, b);
      expect(await originHits(a), 1);
      expect(await originHits(b), 1);

      expect(await cache!.clearFailures(), greaterThanOrEqualTo(2),
          reason: 'both records should be reported as cleared');

      await failingGet(cache!, a);
      await failingGet(cache!, b);
      expect(await originHits(a), 2);
      expect(await originHits(b), 2);
    });

    testWidgets('a 401 is never remembered', (tester) async {
      // Authorisation failures describe the caller, and the caller can change
      // without the cache hearing about it. Remembering one means an app that
      // re-authenticates stays broken for the length of the window.
      cache = await newCache(
          negativeCache: const NegativeCacheConfig(enabled: true));
      await _post('/auth/reset');
      final url =
          '$_testServerBase/auth/protected?t=${DateTime.now().microsecondsSinceEpoch}';

      expect(await failingGet(cache!, url), isNotNull);
      expect(await failingGet(cache!, url), isNotNull);

      expect(await originHits(url), 2,
          reason: 'a 401/403 must not be remembered - credentials can change '
              'between the two calls');
    });

    testWidgets('a per-request override applies with the cache opted out',
        (tester) async {
      // The cache policy says off; this one call says on. Exercises the
      // per-request `negativeCacheJson` path across the bridge, which is
      // marshalled separately from the cache-level config.
      cache = await newCache();
      final url = _missingUrl();
      const opts = GetOptions(
        negativeCache: NegativeCacheConfig(enabled: true),
      );

      expect(await failingGet(cache!, url, options: opts), isNotNull);
      expect(await originHits(url), 1);

      expect(await failingGet(cache!, url, options: opts), isNotNull);
      expect(await originHits(url), 1,
          reason: 'a per-request negativeCache must reach the native layer; '
              'if this fails the override is being dropped at the bridge');
    });

    testWidgets('remember: false consults without recording', (tester) async {
      cache = await newCache(
        negativeCache: const NegativeCacheConfig(enabled: true, remember: false),
      );
      final url = _missingUrl();

      await failingGet(cache!, url);
      await failingGet(cache!, url);

      expect(await originHits(url), 2,
          reason: 'with nothing recorded there is nothing to suppress');
    });
  });
}
