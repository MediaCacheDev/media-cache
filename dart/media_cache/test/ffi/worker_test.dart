import 'dart:convert';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/media_cache.dart';

import 'support.dart';

void main() {
  group('desktop calls on worker isolates', skip: needsCore, () {
    late MediaCache cache;

    setUp(() async {
      final dir = tempCacheDir(addTearDown);
      cache = await MediaCache.create(
        CacheConfig(basePath: dir.path, logLevel: LogLevel.silent),
      );
      addTearDown(cache.dispose);
    });

    test('a put reads back through every lookup', () async {
      final key = await cache.put(
        null,
        Uint8List.fromList(utf8.encode('hello')),
        options: const PutOptions(cacheKey: 'greeting', tags: ['t']),
      );
      expect(key, 'greeting');
      expect(await cache.has('greeting'), isTrue);

      final media = await cache.get(
        'greeting',
        options: const GetOptions(
          cacheKey: 'greeting',
          strategy: CacheStrategy.cacheOnly,
        ),
      );
      expect(media, isNotNull);
      expect(media!.fromCache, isTrue);
      expect(await media.text(), 'hello');

      final entry = await cache.getEntry('greeting');
      expect(entry?.tags, ['t']);
      expect((await cache.listAll()).map((e) => e.cacheKey), ['greeting']);
      expect((await cache.stats()).entryCount, 1);
      expect(await cache.readBlocking('greeting', 0, 5), utf8.encode('hello'));

      expect(await cache.invalidateByTag('t'), 1);
      expect(await cache.has('greeting'), isFalse);
    });

    test('a cache-only miss is an error from the core', () async {
      await expectLater(
        cache.get(
          'https://example.invalid/missing',
          options: const GetOptions(strategy: CacheStrategy.cacheOnly),
        ),
        throwsA(isA<MediaCacheException>()),
      );
    });

    test('concurrent calls each get their own answer', () async {
      await Future.wait([
        for (var i = 0; i < 20; i++)
          cache.put(
            null,
            Uint8List.fromList([i]),
            options: PutOptions(cacheKey: 'k$i'),
          ),
      ]);
      final present = await Future.wait([
        for (var i = 0; i < 20; i++) cache.has('k$i'),
      ]);
      expect(present, everyElement(isTrue));
      expect((await cache.stats()).entryCount, 20);
    });
  });
}
