/// End-to-end tests for the EXAMPLE `"xor-fs"` encrypting storage adapter in
/// examples/flutter. The adapter comes from the shared
/// `tester-plugins/xor_fs_adapter_example.cpp` compiled into the app target
/// (the local demo_plugins plugin on iOS, app/src/main/cpp on Android); Dart selects it
/// with `CacheConfig(storageAdapterType: 'xor-fs')`.
///
/// Mirrors examples/ios XorFsAdapterE2ETests.swift and examples/android
/// XorFsAdapterE2ETest.kt.
///
/// Run with:
///   flutter test integration_test/xor_fs_adapter_test.dart -d <device_id>
library xor_fs_adapter_test;

import 'dart:io';

import 'package:flutter/foundation.dart';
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
    basePath = '${dir.path}/mediacache_xor_fs_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  setUp(() async {
    await DemoPluginCounters.resetXorFsCounters();
  });

  testWidgets('xor-fs example linked + constructor ran', (tester) async {
    expect(
      await DemoPluginCounters.xorFsLoaded(),
      isTrue,
      reason: 'xor_fs_adapter_example.cpp is not compiled into the app target',
    );
  });

  testWidgets('stored bytes are sealed on disk and read back plain',
      (tester) async {
    final runDir = '$basePath/${DateTime.now().microsecondsSinceEpoch}';
    Directory(runDir).createSync(recursive: true);
    final cache = await MediaCache.create(
      CacheConfig(
        basePath: runDir,
        ttl: -1,
        storageAdapterType: 'xor-fs',
        storageAdapterConfig: {'key': 'flutter-e2e-key'},
      ),
    );
    addTearDown(cache.dispose);

    final url = '$_testServerBase/image/a';
    final first = await cache.get(url);
    expect(first, isNotNull);
    final hit = await cache.get(url);
    expect(hit!.fromCache, isTrue);
    expect(await DemoPluginCounters.xorFsCreatedCount(), greaterThanOrEqualTo(1),
        reason: 'the example "xor-fs" factory must have been invoked');

    // A sealed file is never handed out as the body; data() decrypts.
    expect(hit.src, isEmpty);
    final plaintext = await hit.data();
    expect(plaintext.length, hit.sizeBytes);
    expect(await first!.data(), plaintext);

    final stored = Directory('$runDir/data')
        .listSync(recursive: true)
        .whereType<File>()
        .map((f) => f.readAsBytesSync())
        .toList();
    expect(stored.any((b) => b.length == plaintext.length), isTrue,
        reason: 'the sealed body lives under <basePath>/data');
    expect(stored.any((b) => listEquals(b, plaintext)), isFalse,
        reason: 'no plaintext copy on disk');
  });
}
