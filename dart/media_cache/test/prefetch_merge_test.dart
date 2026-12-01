import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/prefetch.dart';
import 'package:media_cache/src/types.dart';

/// Unit tests for the prefetch option-merge (the only Dart-specific bit of
/// `MediaCache.prefetch`). Deep fetch/idempotency semantics are covered by the
/// C++ core suite + Flutter device e2e; this pins the merge rules that mirror
/// the JS/C++/Swift/Kotlin implementations.
void main() {
  group('mergePrefetchOptions', () {
    test('defaults priority to low when neither layer sets one', () {
      final merged = mergePrefetchOptions(null, null);
      expect(merged.priority, DownloadPriority.low);
    });

    test('honors an explicit item priority over the low default', () {
      final merged = mergePrefetchOptions(
        null,
        const GetOptions(priority: DownloadPriority.high),
      );
      expect(merged.priority, DownloadPriority.high);
    });

    test('inherits a shared priority when the item leaves it default', () {
      final merged = mergePrefetchOptions(
        const GetOptions(priority: DownloadPriority.background),
        const GetOptions(),
      );
      expect(merged.priority, DownloadPriority.background);
    });

    test('unions tags from shared and item (deduped)', () {
      final merged = mergePrefetchOptions(
        const GetOptions(tags: ['shared', 'common']),
        const GetOptions(tags: ['item', 'common']),
      );
      expect(merged.tags.toSet(), {'shared', 'common', 'item'});
      // No duplicate of the common tag.
      expect(merged.tags.where((t) => t == 'common').length, 1);
    });

    test('takes cacheKey ONLY from the item (shared cacheKey dropped)', () {
      final merged = mergePrefetchOptions(
        const GetOptions(cacheKey: 'shared-key'),
        const GetOptions(cacheKey: 'item-key'),
      );
      expect(merged.cacheKey, 'item-key');
    });

    test('drops a shared cacheKey entirely when the item has none', () {
      final merged = mergePrefetchOptions(
        const GetOptions(cacheKey: 'shared-key'),
        const GetOptions(),
      );
      expect(merged.cacheKey, isNull);
    });

    test('item wins on ttl; inherits shared ttl when item leaves it unset', () {
      expect(
        mergePrefetchOptions(
          const GetOptions(ttl: 999),
          const GetOptions(ttl: 111),
        ).ttl,
        111,
      );
      expect(
        mergePrefetchOptions(
          const GetOptions(ttl: 999),
          const GetOptions(),
        ).ttl,
        999,
      );
    });

    test('merges headers with item overriding shared per key', () {
      final merged = mergePrefetchOptions(
        const GetOptions(headers: {'a': '1', 'b': '2'}),
        const GetOptions(headers: {'b': '9', 'c': '3'}),
      );
      expect(merged.headers, {'a': '1', 'b': '9', 'c': '3'});
    });

    test('an item strategy wins; else inherits shared', () {
      expect(
        mergePrefetchOptions(
          const GetOptions(strategy: CacheStrategy.networkFirst),
          const GetOptions(strategy: CacheStrategy.networkOnly),
        ).strategy,
        CacheStrategy.networkOnly,
      );
      expect(
        mergePrefetchOptions(
          const GetOptions(strategy: CacheStrategy.networkFirst),
          const GetOptions(),
        ).strategy,
        CacheStrategy.networkFirst,
      );
    });

    test('item timeouts win per field; unset fields come from shared', () {
      final merged = mergePrefetchOptions(
        const GetOptions(
          timeouts: TransportTimeouts(connectMs: 1000, stallMs: 2000),
        ),
        const GetOptions(timeouts: TransportTimeouts(stallMs: 3000)),
      );
      expect(merged.timeouts?.connectMs, 1000);
      expect(merged.timeouts?.stallMs, 3000);
    });

    test('an item maxInMemoryBodyBytes wins; else inherits shared', () {
      expect(
        mergePrefetchOptions(
          const GetOptions(maxInMemoryBodyBytes: 1000),
          const GetOptions(maxInMemoryBodyBytes: 2000),
        ).maxInMemoryBodyBytes,
        2000,
      );
      expect(
        mergePrefetchOptions(
          const GetOptions(maxInMemoryBodyBytes: 1000),
          const GetOptions(),
        ).maxInMemoryBodyBytes,
        1000,
      );
    });

    test('an item negativeCache wins whole; else inherits shared', () {
      const shared = NegativeCacheConfig(enabled: true);
      const item = NegativeCacheConfig(consult: false);
      expect(
        mergePrefetchOptions(
          const GetOptions(negativeCache: shared),
          const GetOptions(negativeCache: item),
        ).negativeCache,
        same(item),
      );
      expect(
        mergePrefetchOptions(
          const GetOptions(negativeCache: shared),
          const GetOptions(),
        ).negativeCache,
        same(shared),
      );
    });
  });
}
