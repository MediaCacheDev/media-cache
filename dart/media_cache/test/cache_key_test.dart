import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/cache_key.dart';

/// These are the C++ core's own cases from
/// `cpp/libmediacache/tests/test_cache_key.cpp`, ported one-for-one. The
/// Dart rules have to agree with the engine's byte-for-byte: `MediaCache`
/// derives keys locally (no round-trip) and `Handle.on` filters
/// events by comparing that local key against the key the engine put on the
/// event, so any divergence shows up as a handle that silently sees nothing.
void main() {
  // `flutter test` runs from the package root.
  group('conformance/cache-keys.json', () {
    final cases =
        (jsonDecode(
                  File('../../conformance/cache-keys.json').readAsStringSync(),
                )
                as Map<String, dynamic>)['cases']
            as List<dynamic>;

    for (final c in cases.cast<Map<String, dynamic>>()) {
      final url = c['url'] as String;
      final cacheKey = c['cacheKey'] as String;
      final cacheKeyWithoutQuery =
          (c['cacheKeyWithoutQuery'] as String?) ?? cacheKey;
      test(c['name'] as String, () {
        expect(normalizeUrl(url, includeQueryString: true), cacheKey);
        expect(normalizeUrl(url), cacheKeyWithoutQuery);
        expect(
          normalizeUrl(cacheKey, includeQueryString: true),
          cacheKey,
          reason: 'idempotent',
        );
      });
    }
  });

  group('normalizeUrl', () {
    test('strips query parameters by default', () {
      expect(
        normalizeUrl('https://cdn.example.com/hero.jpg?token=abc123'),
        'https://cdn.example.com/hero.jpg',
      );
    });

    test('strips fragment identifiers', () {
      expect(
        normalizeUrl('https://cdn.example.com/page.html#section'),
        'https://cdn.example.com/page.html',
      );
    });

    test('preserves path', () {
      expect(
        normalizeUrl('https://cdn.example.com/images/photo.jpg'),
        'https://cdn.example.com/images/photo.jpg',
      );
    });

    test('handles invalid urls gracefully', () {
      expect(normalizeUrl('not-a-url'), 'not-a-url');
    });

    test('includes query string when opted in', () {
      expect(
        normalizeUrl(
          'https://cdn.example.com/img.jpg?width=800&format=webp',
          includeQueryString: true,
        ),
        'https://cdn.example.com/img.jpg?format=webp&width=800',
      );
    });

    test('sorts query parameters for stability', () {
      expect(
        normalizeUrl(
          'https://cdn.example.com/img.jpg?z=1&a=2',
          includeQueryString: true,
        ),
        normalizeUrl(
          'https://cdn.example.com/img.jpg?a=2&z=1',
          includeQueryString: true,
        ),
      );
    });

    test('strips query and fragment', () {
      expect(
        normalizeUrl('https://cdn.example.com/v.mp4?sig=abc#t=10'),
        'https://cdn.example.com/v.mp4',
      );
    });

    test('handles url without path', () {
      expect(
        normalizeUrl('https://cdn.example.com'),
        'https://cdn.example.com/',
      );
    });

    test('handles url with port', () {
      expect(
        normalizeUrl('https://cdn.example.com:8080/file.mp4?x=1'),
        'https://cdn.example.com:8080/file.mp4',
      );
    });

    test('preserves http scheme', () {
      expect(
        normalizeUrl('http://cdn.example.com/file.mp4'),
        'http://cdn.example.com/file.mp4',
      );
    });

    test('empty query string omits question mark', () {
      expect(
        normalizeUrl(
          'https://cdn.example.com/img.jpg?',
          includeQueryString: true,
        ),
        'https://cdn.example.com/img.jpg',
      );
    });

    test('different query strings produce different keys', () {
      expect(
        normalizeUrl(
          'https://cdn.example.com/list?page=1',
          includeQueryString: true,
        ),
        isNot(
          normalizeUrl(
            'https://cdn.example.com/list?page=2',
            includeQueryString: true,
          ),
        ),
      );
    });

    test('same url with and without query differ when included', () {
      expect(
        normalizeUrl(
          'https://cdn.example.com/img.jpg',
          includeQueryString: true,
        ),
        isNot(
          normalizeUrl(
            'https://cdn.example.com/img.jpg?v=1',
            includeQueryString: true,
          ),
        ),
      );
    });

    test('sorts the multi-param shape the handle tests use', () {
      // The regression that motivated this: an emulator URL whose control
      // params are written in non-alphabetical order. A raw pass-through key
      // never matches the engine's sorted one.
      expect(
        normalizeUrl(
          'http://10.0.2.2:4567/media/v.mp4?__throttle_kbps=16000&__cad=base',
          includeQueryString: true,
        ),
        'http://10.0.2.2:4567/media/v.mp4?__cad=base&__throttle_kbps=16000',
      );
    });
  });
}
