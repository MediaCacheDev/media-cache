import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/media_cache.dart';

/// A network-only result has no file: its bytes are in memory and `src` is
/// empty. `data()` / `text()` / `json()` read the memory, and reading the empty
/// `src` reports it so the caller learns to use them.
void main() {
  CachedMedia inMemory(List<int> bytes, {void Function()? onEmptySrcRead}) =>
      CachedMedia(
        src: '',
        fromCache: false,
        sizeBytes: bytes.length,
        cacheKey: 'k',
        body: Uint8List.fromList(bytes),
        onEmptySrcRead: onEmptySrcRead,
      );

  test('data, text and json read the in-memory body', () async {
    final media = inMemory(utf8.encode('{"a":1}'));

    expect(await media.data(), utf8.encode('{"a":1}'));
    expect(await media.text(), '{"a":1}');
    expect(await media.json(), {'a': 1});
  });

  test('reading the empty src of an in-memory result reports it', () {
    var reported = 0;
    final media = inMemory([1], onEmptySrcRead: () => reported++);

    expect(media.src, '');
    expect(reported, 1);
  });

  test('an empty src with no in-memory body is not reported', () {
    var reported = 0;
    final media = CachedMedia(
      src: '',
      fromCache: true,
      sizeBytes: 0,
      cacheKey: 'k',
      onEmptySrcRead: () => reported++,
    );

    expect(media.src, '');
    expect(reported, 0);
  });

  group('a stored body with no file', () {
    CachedMedia stored(Future<Uint8List?> Function() readStored,
            {void Function()? onEmptySrcRead}) =>
        CachedMedia(
          src: '',
          fromCache: true,
          sizeBytes: 7,
          cacheKey: 'k',
          readStored: readStored,
          onEmptySrcRead: onEmptySrcRead,
        );

    test('data and text read through the cache', () async {
      var reads = 0;
      final media = stored(() async {
        reads++;
        return Uint8List.fromList(utf8.encode('{"b":2}'));
      });

      expect(await media.data(), utf8.encode('{"b":2}'));
      expect(await media.text(), '{"b":2}');
      expect(await media.json(), {'b': 2});
      expect(reads, 3, reason: 'read when asked, not held');
    });

    test('data throws once the body is no longer stored', () {
      final media = stored(() async => null);
      expect(media.data(), throwsA(isA<MediaCacheException>()));
    });

    test('reading its empty src reports it', () {
      var reported = 0;
      final media = stored(() async => null, onEmptySrcRead: () => reported++);

      expect(media.src, '');
      expect(reported, 1);
    });
  });
}
