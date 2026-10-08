/// End-to-end `MediaCache.put()` parity tests for test-app-flutter.
///
/// These are the Flutter-side anchors for the cross-SDK `.put()` rollout
/// (cross-sdk_put_method plan). Other SDKs' anchor suites:
///   • JS       - packages/media-cache/test/put.test.ts
///   • C++      - libmediacache/tests/put_test.cpp
///   • Swift    - MediaCacheKit/Tests/MediaCacheKitTests/MediaCachePutTests.swift
///   • Kotlin   - media-cache-android/.../MediaCachePutInstrumentedTest.kt
///   • RN       - test-app-rn/.../TestRunnerScreen `put-*` ops + Detox cases
///   • Capacitor - test-app-capacitor/.../TestRunnerPage `put-*` flows
///
/// Run with:
///   flutter test integration_test/put_test.dart -d <device_id>
library put_test;

import 'dart:io';
import 'dart:typed_data';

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
    basePath = '${dir.path}/mediacache_put_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  Future<MediaCache> makeCache() async {
    final runDir =
        '$basePath/${DateTime.now().microsecondsSinceEpoch}-put';
    return MediaCache.create(
      CacheConfig(
        basePath: runDir,
        maxSizeBytes: 50 * 1024 * 1024,
        ttl: -1,
        logLevel: LogLevel.debug,
      ),
    );
  }

  // ── put(url, data): stored bytes are addressable by url ──
  testWidgets(
    'put(url, data): stores entry against url and exposes it via getEntry',
    (tester) async {
      final cache = await makeCache();
      try {
        final url = '$_testServerBase/put/a';
        final data = Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8]);
        final cacheKey = await cache.put(url, data);

        final entry = await cache.getEntry(cacheKey);
        expect(entry, isNotNull,
            reason: 'put() should produce a retrievable CacheEntry');
        expect(entry!.complete, isTrue,
            reason: 'put() inserts complete bytes - never partial');
        expect(entry.totalSize, 8,
            reason: 'totalSize should match the bytes we wrote');
        // refetchable must be true - `put(url, …)` persists the URL
        // so the strategy engine can refetch on expiry.
        expect(entry.requestDefaults.refetchable, isTrue,
            reason: 'url-bound puts must persist the URL for refetch');
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── put(null, data, cacheKey): key-only entries are not refetchable ──
  testWidgets(
    'put(null, data, cacheKey): cacheKey-only entry has refetchable=false',
    (tester) async {
      final cache = await makeCache();
      try {
        final data = Uint8List.fromList([10, 20, 30, 40]);
        final cacheKey = await cache.put(
          null,
          data,
          options: const PutOptions(cacheKey: 'put-keyless'),
        );

        final entry = await cache.getEntry(cacheKey);
        expect(entry, isNotNull);
        expect(entry!.complete, isTrue);
        expect(entry.totalSize, 4);
        // Empty URL is the wire-level signal that this entry was inserted
        // without a refetch source - strategy engine must not attempt
        // network I/O on expiry.
        expect(entry.url, anyOf('', isNull));
        expect(entry.requestDefaults.refetchable, isFalse,
            reason: 'key-only puts must surface refetchable=false');
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── put(null, data, {}): missing cacheKey is rejected synchronously ──
  testWidgets(
    'put(null, data, {}): throws when neither url nor cacheKey are present',
    (tester) async {
      final cache = await makeCache();
      try {
        // The Dart facade pre-flights this guard so callers get an
        // ArgumentError synchronously rather than a swallowed
        // PUT_INVALID from the native bridge. Mirrors the Swift /
        // Kotlin / RN / Capacitor "put requires url or cacheKey" rule.
        expect(
          () => cache.put(null, Uint8List.fromList([0])),
          throwsArgumentError,
        );
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── put() persists CacheRequestOptions as requestDefaults ──
  testWidgets(
    'put(url, data, options): persists strategy/priority/headers/credentials',
    (tester) async {
      final cache = await makeCache();
      try {
        final url = '$_testServerBase/put/with-defaults';
        final data = Uint8List.fromList([1, 2, 3]);
        final cacheKey = await cache.put(
          url,
          data,
          options: const PutOptions(
            strategy: CacheStrategy.staleWhileRevalidate,
            priority: DownloadPriority.high,
            ignoreServerHeaders: true,
            headers: {'X-Test': 'put'},
            credentials: 'include',
          ),
        );

        final entry = await cache.getEntry(cacheKey);
        expect(entry, isNotNull);
        final rd = entry!.requestDefaults;
        expect(rd.strategy, CacheStrategy.staleWhileRevalidate,
            reason: 'put() options must persist as entry.requestDefaults');
        expect(rd.priority, DownloadPriority.high);
        expect(rd.ignoreServerHeaders, isTrue);
        expect(rd.credentials, 'include');
        expect(rd.headers?['X-Test'], 'put');
        expect(rd.refetchable, isTrue);
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── put() then get(cache-only) returns stored bytes without network ──
  testWidgets(
    'put + get(cache-only): returns stored bytes without fetch',
    (tester) async {
      final cache = await makeCache();
      try {
        final data = Uint8List.fromList([99, 98, 97, 96, 95]);
        final cacheKey = await cache.put(
          null,
          data,
          options: const PutOptions(cacheKey: 'put-then-get'),
        );

        final r = await cache.get(
          // Pass the key as the URL - `cache-only` resolves via cacheKey
          // first, then falls back to URL hashing. Matches the contract
          // we exercise in the JS / Swift / Kotlin anchor tests.
          'put-then-get',
          options: const GetOptions(
            strategy: CacheStrategy.cacheOnly,
            cacheKey: 'put-then-get',
          ),
        );

        expect(r, isNotNull,
            reason: 'cache-only get() must serve the put-inserted entry');
        expect(r!.fromCache, isTrue,
            reason: 'cache-only must never fall back to network');
        expect(r.sizeBytes, 5,
            reason: 'sizeBytes should match the put payload');
        expect(r.cacheKey, cacheKey);
      } finally {
        await cache.dispose();
      }
    },
  );
}
