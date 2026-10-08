import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/types.dart';

void main() {
  group('resolvedGetOptions', () {
    Future<SignedUrlResult> resolver(String cacheKey) async =>
        SignedUrlResult(url: 'https://signed.example/$cacheKey');

    const retry = RetryConfig();
    const timeouts = TransportTimeouts(connectMs: 1000, stallMs: 2000);
    const negativeCache = NegativeCacheConfig(consult: false);
    const range = ByteRange(fromBytes: 10, toBytes: 20);
    const rangeSeconds = SecondsRange(fromSeconds: 1, toSeconds: 2);

    final opts = GetOptions(
      strategy: CacheStrategy.networkFirst,
      ttl: 60,
      cacheKey: 'original-key',
      ignoreServerHeaders: true,
      tags: const ['a'],
      headers: const {'X-Test': '1'},
      includeQueryString: false,
      resolveSignedUrl: resolver,
      retry: retry,
      timeouts: timeouts,
      negativeCache: negativeCache,
      maxInMemoryBodyBytes: 1234,
      pinned: true,
      priority: DownloadPriority.high,
      range: range,
      rangeSeconds: rangeSeconds,
      version: 'v2',
    );

    test('keeps every field but the resolver, and pins the cache key', () {
      final out = resolvedGetOptions(opts, 'pinned-key');

      expect(out.cacheKey, 'pinned-key');
      expect(out.resolveSignedUrl, isNull);
      expect(out.strategy, CacheStrategy.networkFirst);
      expect(out.ttl, 60);
      expect(out.ignoreServerHeaders, isTrue);
      expect(out.tags, ['a']);
      expect(out.headers, {'X-Test': '1'});
      expect(out.includeQueryString, isFalse);
      expect(out.retry, same(retry));
      expect(out.timeouts, same(timeouts));
      expect(out.negativeCache, same(negativeCache));
      expect(out.maxInMemoryBodyBytes, 1234);
      expect(out.pinned, isTrue);
      expect(out.priority, DownloadPriority.high);
      expect(out.range, same(range));
      expect(out.rangeSeconds, same(rangeSeconds));
      expect(out.version, 'v2');
    });
  });
}
