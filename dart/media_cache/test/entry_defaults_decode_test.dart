/// Read-back of the fields an entry persists.
///
/// `RequestDefaults.retry` was declared here from the start and never once
/// populated - there was no `fromJson` to populate it with, and a null that
/// should have held a policy looks exactly like a policy that was never set.
library;

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/media_cache.dart';

void main() {
  group('RetryConfig.fromJson', () {
    test('round-trips through toJson', () {
      const original = RetryConfig(
        transport: TransportRetryConfig(
          enabled: true,
          maxRetries: 5,
          waitForReconnect: false,
          reconnectWaitMs: 1500,
          backoff: RetryBackoff.linear,
          backoffDelayMs: 250,
          maxBackoffDelayMs: 9000,
          backoffJitter: 0.35,
        ),
        http: HttpRetryConfig(
          enabled: true,
          maxRetries: 2,
          backoff: RetryBackoff.fixed,
          backoffDelayMs: 100,
          maxBackoffDelayMs: 800,
          backoffJitter: 0.1,
          perStatusCode: {
            429: StatusCodeRetryConfig(
              retry: true,
              backoffMs: 2000,
              maxRetries: 4,
            ),
            503: StatusCodeRetryConfig(retry: false),
          },
        ),
      );

      final decoded = RetryConfig.fromJson(original.toJson());

      expect(decoded.transport!.enabled, isTrue);
      expect(decoded.transport!.maxRetries, 5);
      expect(decoded.transport!.waitForReconnect, isFalse);
      expect(decoded.transport!.reconnectWaitMs, 1500);
      expect(decoded.transport!.backoff, RetryBackoff.linear);
      expect(decoded.transport!.backoffDelayMs, 250);
      expect(decoded.transport!.maxBackoffDelayMs, 9000);
      expect(decoded.transport!.backoffJitter, 0.35);

      expect(decoded.http!.enabled, isTrue);
      expect(decoded.http!.maxRetries, 2);
      expect(decoded.http!.backoff, RetryBackoff.fixed);
      expect(decoded.http!.perStatusCode![429]!.retry, isTrue);
      expect(decoded.http!.perStatusCode![429]!.backoffMs, 2000);
      expect(decoded.http!.perStatusCode![429]!.maxRetries, 4);
      expect(decoded.http!.perStatusCode![503]!.retry, isFalse);
    });

    test('leaves an absent lane null rather than inventing defaults', () {
      final decoded = RetryConfig.fromJson({
        'transport': {'maxRetries': 1},
      });
      expect(decoded.http, isNull);
      expect(decoded.transport!.maxRetries, 1);
      // Unset stays unset: the resolver falls through to cache config, and a
      // decoded `false` here would silently override it.
      expect(decoded.transport!.enabled, isNull);
    });

    test('survives a curve a newer core wrote', () {
      final decoded = RetryConfig.fromJson({
        'transport': {'backoff': 'fibonacci', 'maxRetries': 7},
      });
      expect(decoded.transport!.backoff, isNull);
      expect(decoded.transport!.maxRetries, 7);
    });

    test('tolerates an empty object', () {
      final decoded = RetryConfig.fromJson({});
      expect(decoded.transport, isNull);
      expect(decoded.http, isNull);
    });
  });

  group('RequestDefaults.fromMap', () {
    test('decodes retry from the method-channel map', () {
      final rd = RequestDefaults.fromMap({
        'strategy': 'network-first',
        'version': 'v3',
        'refetchable': true,
        'retry': {
          'transport': {'maxRetries': 4},
        },
      });
      expect(rd.strategy, CacheStrategy.networkFirst);
      expect(rd.version, 'v3');
      expect(rd.refetchable, isTrue);
      expect(rd.retry!.transport!.maxRetries, 4);
    });

    test('leaves retry null when the platform sent none', () {
      expect(RequestDefaults.fromMap({'refetchable': false}).retry, isNull);
    });
  });

  group('CacheEntry.tags', () {
    test('defaults to empty rather than null', () {
      const e = CacheEntry(
        cacheKey: 'k',
        url: 'https://cdn.test/a.bin',
        totalSize: 10,
        cachedBytes: 10,
        complete: true,
        createdAt: 1,
        lastAccessedAt: 2,
        expiresAt: 0,
      );
      expect(e.tags, isEmpty);
    });
  });
}
