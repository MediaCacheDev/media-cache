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
        key: 'k',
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
      key: 'k',
      onEmptySrcRead: () => reported++,
    );

    expect(media.src, '');
    expect(reported, 0);
  });
}
