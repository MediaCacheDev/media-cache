/// End-to-end on-disk layout & filenaming tests for test-app-flutter.
///
/// Pins the Mirror / Flat / Hashed contract one layer above the C++ unit
/// tests (`libmediacache/tests/test_storage_layout.cpp`) and the JS/Node
/// adapter tests — these integration tests reach all the way through the
/// public Dart `MediaCache` facade, the FFI bridge, and the C++
/// `RangeStore` to walk the actual on-disk tree the engine produces
/// inside the app's tmp dir.
///
/// `put()` is used (rather than network-fetching `get()`) so the suite
/// stays hermetic — no test server, no MockWebServer, no flakes. The
/// path-shape contract is identical for both code paths because both
/// funnel through `RangeStore::dataPath()`.
///
/// Sibling suites (kept in lockstep so a contract change here flags
/// cross-platform):
///   • Android: test-app-android/.../StorageLayoutE2ETest.kt
///   • iOS:     test-app-ios/Tests/DemoPluginsE2ETests/StorageLayoutE2ETests.swift
///
/// Run with:
///   flutter test integration_test/storage_layout_test.dart -d <device_id>
library storage_layout_test;

import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_layout_tests';
    final d = Directory(basePath);
    if (d.existsSync()) d.deleteSync(recursive: true);
  });

  // Returns `(cache, root, dataDir)` where `dataDir` is `<root>/data` —
  // the engine appends `/data` when constructing the `RangeStore` (see
  // `MediaCache::MediaCache()` in `media_cache.cpp`). Every on-disk
  // assertion below walks `dataDir`, not `root`.
  Future<(MediaCache, Directory, Directory)> makeCache({
    String layout = 'mirror',
    String defaultNaming = 'original',
  }) async {
    final root =
        '$basePath/${DateTime.now().microsecondsSinceEpoch}-${layout}-${defaultNaming}';
    final cache = await MediaCache.create(
      config: CacheConfig(
        basePath: root,
        maxSizeBytes: 10 * 1024 * 1024,
        defaultTTL: -1,
        layout: layout,
        defaultNaming: defaultNaming,
      ),
    );
    return (cache, Directory(root), Directory('$root/data'));
  }

  String listTree(Directory root) {
    if (!root.existsSync()) return '<missing>';
    final lines = <String>[];
    for (final e in root.listSync(recursive: true)) {
      lines.add(e.path.replaceFirst('${root.path}/', ''));
    }
    return '\n  ${lines.join('\n  ')}';
  }

  // ── Mirror layout: custom cacheKey with slashes creates real folders ──
  testWidgets(
    'mirror layout: slash-separated custom cacheKey creates real folders',
    (tester) async {
      final (cache, _, dataDir) = await makeCache(layout: 'mirror');
      try {
        await cache.put(
          null,
          Uint8List.fromList('hero-bytes'.codeUnits),
          options: const PutOptions(cacheKey: 'assets/images/hero.jpg'),
        );

        // The user-facing contract: every `/` in a custom cacheKey
        // becomes a real directory boundary, mirroring the same
        // behaviour URL-shaped keys get for free. README §"Custom
        // cacheKeys with slashes shape the on-disk tree" pins this.
        final expected = File('${dataDir.path}/assets/images/hero.jpg');
        expect(expected.existsSync(), isTrue,
            reason:
                'expected mirror layout at ${expected.path}; saw: ${listTree(dataDir)}');
        expect(expected.lengthSync(), 10);
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── Mirror layout: filename override REPLACES the leaf segment ──
  testWidgets(
    'mirror layout: filename override replaces the leaf segment',
    (tester) async {
      final (cache, _, dataDir) = await makeCache(layout: 'mirror');
      try {
        await cache.put(
          null,
          Uint8List(8),
          options: const PutOptions(
            cacheKey: 'assets/images/hero.jpg',
            filename: 'thumb.jpg',
          ),
        );

        // Filename override replaces the URL-basename / cacheKey leaf
        // rather than nesting inside it — same semantics as JS and C++.
        expect(
          File('${dataDir.path}/assets/images/hero.jpg').existsSync(),
          isFalse,
          reason: 'leaf segment should be replaced, not turned into a folder',
        );
        expect(
          File('${dataDir.path}/assets/images/thumb.jpg').existsSync(),
          isTrue,
          reason: 'expected filename override; saw: ${listTree(dataDir)}',
        );
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── Flat layout: every entry sits at the root, no per-key dirs ──
  testWidgets(
    'flat layout: every entry shares the root directory',
    (tester) async {
      final (cache, _, dataDir) = await makeCache(layout: 'flat');
      try {
        await cache.put(null, Uint8List.fromList([1]),
            options: const PutOptions(cacheKey: 'alpha', filename: 'alpha.bin'));
        await cache.put(null, Uint8List.fromList([2]),
            options: const PutOptions(cacheKey: 'beta', filename: 'beta.bin'));

        // Data files live as immediate children of the root. Per-key byte
        // coverage is folded into the index record (at `<root>/index.json` +
        // `<root>/entries/`, siblings of `dataDir`), so Flat layout no longer
        // needs a `.index/` coverage sidecar; if a `.index/` folder appears at
        // all it only holds composite member/signed-url sidecars. Either way
        // Flat must create NO per-entry data directories.
        expect(File('${dataDir.path}/alpha.bin').existsSync(), isTrue);
        expect(File('${dataDir.path}/beta.bin').existsSync(), isTrue);

        final nonIndexDirs = dataDir
            .listSync()
            .whereType<Directory>()
            .where((d) => d.uri.pathSegments
                .where((s) => s.isNotEmpty)
                .last !=
                '.index')
            .map((d) => d.path)
            .toList();
        expect(nonIndexDirs, isEmpty,
            reason: 'Flat layout must not create per-entry folders');
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── Hashed layout: opaque per-key directories ──
  testWidgets(
    'hashed layout: writes into opaque per-key directories',
    (tester) async {
      final (cache, _, dataDir) = await makeCache(layout: 'hashed');
      try {
        await cache.put(null, Uint8List.fromList([1, 2]),
            options: const PutOptions(cacheKey: 'alpha'));
        await cache.put(null, Uint8List.fromList([3, 4]),
            options: const PutOptions(cacheKey: 'beta'));

        // Hashed layout produces one opaque hex-named directory per key
        // holding the data file. (Per-key coverage now lives in the folded
        // index record at `<root>/index.json` + `<root>/entries/`, not in a
        // per-dir `index.json` sidecar.) Two distinct keys → exactly two
        // sibling directories at the root.
        final dirs = dataDir.listSync().whereType<Directory>().toList();
        expect(dirs.length, 2,
            reason: 'expected 2 per-entry hashed dirs');
        for (final d in dirs) {
          final name =
              d.uri.pathSegments.where((s) => s.isNotEmpty).last;
          expect(name, isNot('alpha'),
              reason: 'hashed layout must not leak the raw key');
          expect(name, isNot('beta'),
              reason: 'hashed layout must not leak the raw key');
        }
      } finally {
        await cache.dispose();
      }
    },
  );

  // ── defaultNaming = "uuid" mints a UUID-shaped basename ──
  testWidgets(
    'defaultNaming=uuid picks a UUID-shaped filename in flat layout',
    (tester) async {
      final (cache, _, dataDir) =
          await makeCache(layout: 'flat', defaultNaming: 'uuid');
      try {
        await cache.put(
          null,
          Uint8List.fromList('payload'.codeUnits),
          options: const PutOptions(cacheKey: 'user/avatar.png'),
        );

        // `defaultNaming: "uuid"` means: when neither `naming` nor an
        // explicit `filename` is supplied, the engine mints a UUID-shaped
        // basename instead of falling through to the URL/cacheKey leaf.
        // We pin the shape (UUIDv4: 8-4-4-4-12 hex), not the value
        // (random by design). URL-less puts have no extension to
        // preserve, so we don't assert on `.png` here (the cacheKey is
        // not a URL — `urlExtension("")` returns "").
        final files = dataDir.listSync().whereType<File>().toList();
        expect(files.length, 1,
            reason: 'expected exactly one data file at root');
        final name = files.single.uri.pathSegments
            .where((s) => s.isNotEmpty)
            .last;
        expect(
          RegExp(r'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-'
              r'[0-9a-f]{4}-[0-9a-f]{12}$').hasMatch(name),
          isTrue,
          reason: 'expected UUID-v4 shaped basename, got "$name"',
        );
      } finally {
        await cache.dispose();
      }
    },
  );
}
