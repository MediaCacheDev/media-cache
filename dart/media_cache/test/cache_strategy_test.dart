import 'dart:convert';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/strategy_wire.dart';
import 'package:media_cache/src/types.dart';

void main() {
  group('CacheStrategy', () {
    test('built-ins carry the core\'s type names', () {
      expect(CacheStrategy.cacheFirst.type, 'cache-first');
      expect(CacheStrategy.networkFirst.type, 'network-first');
      expect(CacheStrategy.staleWhileRevalidate.type, 'stale-while-revalidate');
      expect(CacheStrategy.cacheOnly.type, 'cache-only');
      expect(CacheStrategy.networkOnly.type, 'network-only');
    });

    test('fromType returns the built-in for each built-in type', () {
      expect(
        CacheStrategy.fromType('cache-first'),
        same(CacheStrategy.cacheFirst),
      );
      expect(
        CacheStrategy.fromType('network-first'),
        same(CacheStrategy.networkFirst),
      );
      expect(
        CacheStrategy.fromType('cache-only'),
        same(CacheStrategy.cacheOnly),
      );
    });

    test('fromType models network-first\'s fallbackAfterMs', () {
      final s = CacheStrategy.fromType('network-first', {
        'fallbackAfterMs': 750,
      });
      expect(s, isA<NetworkFirst>());
      expect((s as NetworkFirst).fallbackAfterMs, 750);
    });

    test('fromType keeps options a built-in does not model', () {
      final s = CacheStrategy.fromType('cache-first', {'maxAgeMs': 10});
      expect(s, isNot(isA<NetworkFirst>()));
      expect(s.type, 'cache-first');
      expect(s.config, {'maxAgeMs': 10});
    });

    test('fromType names an unregistered type', () {
      expect(
        CacheStrategy.fromType('wifi-only'),
        const CacheStrategy('wifi-only'),
      );
    });

    test('equality is by type and options', () {
      expect(const NetworkFirst(), CacheStrategy.networkFirst);
      expect(
        const NetworkFirst(fallbackAfterMs: 5),
        const CacheStrategy('network-first', {'fallbackAfterMs': 5}),
      );
      expect(
        const NetworkFirst(fallbackAfterMs: 5).hashCode,
        const CacheStrategy('network-first', {'fallbackAfterMs': 5}).hashCode,
      );
      expect(
        const NetworkFirst(fallbackAfterMs: 5),
        isNot(CacheStrategy.networkFirst),
      );
      expect(
        const CacheStrategy('a', {'x': 1}),
        isNot(const CacheStrategy('a', {'x': 2})),
      );
    });

    test('NetworkFirst only reports fallbackAfterMs when set', () {
      expect(CacheStrategy.networkFirst.config, isEmpty);
      expect(const NetworkFirst(fallbackAfterMs: 3000).config, {
        'fallbackAfterMs': 3000,
      });
    });
  });

  group('strategy wire', () {
    test('strategyConfigJson is null without options', () {
      expect(strategyConfigJson(CacheStrategy.cacheFirst), isNull);
    });

    test('strategyConfigJson carries the options', () {
      expect(
        jsonDecode(
          strategyConfigJson(const NetworkFirst(fallbackAfterMs: 500))!,
        ),
        {'fallbackAfterMs': 500},
      );
    });

    test('strategyConfigValue is the bare type or a descriptor', () {
      expect(
        strategyConfigValue(CacheStrategy.staleWhileRevalidate),
        'stale-while-revalidate',
      );
      expect(
        strategyConfigValue(
          const CacheStrategy('poll', {'intervalMs': 1000, 'loud': true}),
        ),
        {'type': 'poll', 'intervalMs': 1000, 'loud': true},
      );
    });

    test('strategiesJson is null for an empty list', () {
      expect(strategiesJson(const []), isNull);
    });

    test('strategiesJson lists descriptors', () {
      expect(
        jsonDecode(
          strategiesJson(const [
            NetworkFirst(fallbackAfterMs: 3000),
            CacheStrategy.cacheOnly,
          ])!,
        ),
        [
          {'type': 'network-first', 'fallbackAfterMs': 3000},
          {'type': 'cache-only'},
        ],
      );
    });

    test('a non-scalar option is rejected', () {
      expect(
        () => strategyConfigJson(
          const CacheStrategy('poll', {
            'nested': <int>[1],
          }),
        ),
        throwsArgumentError,
      );
    });
  });

  group('RequestDefaults.fromMap', () {
    test('surfaces a stored custom type', () {
      expect(
        RequestDefaults.fromMap({'strategy': 'wifi-only'}).strategy,
        const CacheStrategy('wifi-only'),
      );
    });

    test('leaves an absent or empty strategy unset', () {
      expect(RequestDefaults.fromMap({}).strategy, isNull);
      expect(RequestDefaults.fromMap({'strategy': ''}).strategy, isNull);
    });
  });
}
