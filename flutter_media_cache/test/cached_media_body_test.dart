// Tests for the `CachedMediaBody` extension on [CachedMedia] (data() / text() /
// json() / jsonList()) — the cross-platform body-reader API mirroring the
// TS / Swift / Kotlin equivalents.
//
// Body methods read straight from the on-disk cache file pointed to by
// `CachedMedia.src`, so we exercise them by writing temp files and pointing
// `src` at them — no FFI / MethodChannel involvement.

import 'dart:convert';
import 'dart:io';

import 'package:flutter_media_cache/flutter_media_cache.dart';
import 'package:flutter_test/flutter_test.dart';

void main() {
  late Directory tempDir;

  setUp(() async {
    tempDir = await Directory.systemTemp.createTemp('cached_media_body_test_');
  });

  tearDown(() async {
    if (tempDir.existsSync()) {
      await tempDir.delete(recursive: true);
    }
  });

  Future<CachedMedia> writeCached({
    required String name,
    required List<int> bytes,
    bool useFileScheme = false,
  }) async {
    final file = File('${tempDir.path}/$name');
    await file.writeAsBytes(bytes);
    final src = useFileScheme ? 'file://${file.path}' : file.path;
    return CachedMedia(
      src: src,
      fromCache: true,
      sizeBytes: bytes.length,
      key: 'https://cdn.example.com/$name',
    );
  }

  group('CachedMediaBody extension (dart:io)', () {
    test('data() returns raw bytes for plain file path', () async {
      final bytes = [1, 2, 3, 4, 5, 250, 255];
      final media = await writeCached(name: 'raw.bin', bytes: bytes);
      final got = await media.data();
      expect(got, bytes);
    });

    test('data() handles file:// URI prefix', () async {
      final bytes = [9, 8, 7];
      final media = await writeCached(
        name: 'scheme.bin',
        bytes: bytes,
        useFileScheme: true,
      );
      final got = await media.data();
      expect(got, bytes);
    });

    test('text() decodes UTF-8 string', () async {
      final media = await writeCached(
        name: 'note.txt',
        bytes: utf8.encode('hello world ✓'),
      );
      expect(await media.text(), 'hello world ✓');
    });

    test('json() parses a JSON object', () async {
      final media = await writeCached(
        name: 'config.json',
        bytes: utf8.encode('{"name":"alice","age":42}'),
      );
      final parsed = await media.json();
      expect(parsed, {'name': 'alice', 'age': 42});
    });

    test('jsonList() parses a JSON array', () async {
      final media = await writeCached(
        name: 'list.json',
        bytes: utf8.encode('[{"id":1},{"id":2},{"id":3}]'),
      );
      final parsed = await media.jsonList();
      expect(parsed, [
        {'id': 1},
        {'id': 2},
        {'id': 3},
      ]);
    });

    test('data() throws FileSystemException when src points at a missing file',
        () async {
      final media = CachedMedia(
        src: '${tempDir.path}/does-not-exist.bin',
        fromCache: false,
        sizeBytes: 0,
        key: 'missing',
      );
      await expectLater(media.data(), throwsA(isA<FileSystemException>()));
    });
  });
}
