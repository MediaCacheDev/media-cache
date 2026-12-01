/// End-to-end tests for the EXAMPLE SQLite storage/index backend in
/// examples/flutter.
///
/// Proves the Flutter app can drive a host-authored CUSTOM C++ backend: the
/// `"sqlite"` storage + index adapters are NOT part of the cache core - they
/// come from the shared `tester-plugins/sqlite_adapters_example.cpp` compiled
/// into the app target (the local demo_plugins plugin on iOS, app/src/main/cpp
/// on Android) alongside a fetched SQLite amalgamation
/// (`scripts/fetch_sqlite.sh`). From Dart we just pass
/// `CacheConfig(storageAdapterType: 'sqlite', indexAdapterType: 'sqlite')` -
/// exactly the way a real consumer selects a custom backend.
///
/// Mirrors examples/ios SqliteAdapterE2ETests.swift, examples/android
/// SqliteAdapterE2ETest.kt and the examples/rn `sqlite-*` Detox ops. Counters
/// are queried out-of-band via the demo plugin-counters channel.
///
/// Run with:
///   flutter test integration_test/sqlite_adapter_test.dart -d <device_id>
library sqlite_adapter_test;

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
    basePath = '${dir.path}/mediacache_sqlite_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  setUp(() async {
    await DemoPluginCounters.resetSqliteCounters();
  });

  Future<MediaCache> makeCache(
    String runDir, {
    String? storage,
    String? index,
    int maxSizeBytes = 10 * 1024 * 1024,
  }) async {
    Directory(runDir).createSync(recursive: true);
    return MediaCache.create(
      CacheConfig(
        basePath: runDir,
        maxSizeBytes: maxSizeBytes,
        ttl: -1,
        logLevel: LogLevel.debug,
        storageAdapterType: storage,
        indexAdapterType: index,
      ),
    );
  }

  String freshDir(String tag) =>
      '$basePath/${DateTime.now().microsecondsSinceEpoch}-$tag';

  // ── Sanity: example linked + "sqlite" factories registered ──────────

  testWidgets('SQLite example linked + constructor ran', (tester) async {
    expect(
      await DemoPluginCounters.sqliteLoaded(),
      isTrue,
      reason:
          'sqlite_adapters_example not linked or amalgamation not fetched; '
          'run scripts/fetch_sqlite.sh then rebuild',
    );
  });

  // ── Index surface routes through the example C++ adapter ────────────

  testWidgets('index: round-trips + creates index.sqlite via the C++ adapter',
      (tester) async {
    final runDir = freshDir('index');
    final cache = await makeCache(runDir, index: 'sqlite');
    addTearDown(cache.dispose);

    final url = '$_testServerBase/image/a';
    final first = await cache.get(url);
    expect(first, isNotNull);
    expect(first!.fromCache, isFalse);
    expect(await cache.has(url), isTrue);

    expect(
      await DemoPluginCounters.sqliteIndexCreatedCount(),
      greaterThanOrEqualTo(1),
      reason: 'the example SQLite index factory must have been invoked',
    );
    expect(
      File('$runDir/index.sqlite').existsSync(),
      isTrue,
      reason: 'the example index adapter roots its db at <basePath>/index.sqlite',
    );
  });

  // ── Index record survives a cold reopen (§9.6) ──────────────────────

  testWidgets('index: entry persists across a dispose + cold reopen',
      (tester) async {
    final runDir = freshDir('persist');
    final url = '$_testServerBase/image/b';

    final first = await makeCache(runDir, index: 'sqlite');
    final r = await first.get(url);
    expect(r, isNotNull);
    await first.dispose();

    // Cold reopen on the same basePath + same backend.
    final reopened = await makeCache(runDir, index: 'sqlite');
    addTearDown(reopened.dispose);
    expect(
      await reopened.has(url),
      isTrue,
      reason: 'the SQLite index must rehydrate the entry from index.sqlite',
    );
  });

  // ── Storage surface routes through the example C++ adapter ──────────

  testWidgets('storage: round-trips + creates data.sqlite via the C++ adapter',
      (tester) async {
    final runDir = freshDir('storage');
    final cache = await makeCache(runDir, storage: 'sqlite');
    addTearDown(cache.dispose);

    final url = '$_testServerBase/image/c';
    final first = await cache.get(url);
    expect(first, isNotNull);
    expect(first!.fromCache, isFalse);
    final second = await cache.get(url);
    expect(second!.fromCache, isTrue);

    // No file holds the bytes, so there is no path; data() reads them through
    // the adapter rather than from a plaintext copy on disk.
    expect(second.src, isEmpty);
    final bytes = await second.data();
    expect(bytes, isNotEmpty);
    expect(bytes.length, second.sizeBytes);
    expect(await first.data(), bytes);
    expect(Directory('$runDir/data/.assembled').existsSync(), isFalse);

    expect(
      await DemoPluginCounters.sqliteStorageCreatedCount(),
      greaterThanOrEqualTo(1),
      reason: 'the example SQLite storage factory must have been invoked',
    );
    expect(
      File('$runDir/data.sqlite').existsSync(),
      isTrue,
      reason: 'the example storage adapter roots its db at <basePath>/data.sqlite',
    );
  });

  // ── Both surfaces together ──────────────────────────────────────────

  testWidgets('both: index + storage served by the example C++ adapters',
      (tester) async {
    final runDir = freshDir('both');
    final cache = await makeCache(runDir, storage: 'sqlite', index: 'sqlite');
    addTearDown(cache.dispose);

    final url = '$_testServerBase/image/a';
    final first = await cache.get(url);
    expect(first, isNotNull);
    expect(first!.fromCache, isFalse);
    final second = await cache.get(url);
    expect(second!.fromCache, isTrue);

    expect(await DemoPluginCounters.sqliteIndexCreatedCount(),
        greaterThanOrEqualTo(1));
    expect(await DemoPluginCounters.sqliteStorageCreatedCount(),
        greaterThanOrEqualTo(1));
  });
}
