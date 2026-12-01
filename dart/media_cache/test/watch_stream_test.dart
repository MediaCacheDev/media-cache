// Unit tests for `buildWatchStream` - the core of `MediaCache.watch()`.
//
// Exercises the full Stream contract with fake CachedMedia/CacheEvent
// producers, no FFI or platform channels involved:
//   1. emits initial loading=true on listen
//   2. emits resolved snapshot with version after first getFn
//   3. re-emits with new version on each entryRevalidated for matching key
//   4. ignores entryRevalidated for other keys
//   5. ignores non-revalidation events
//   6. metadata-only re-emit on revalidation (no getFn, only getEntryFn)
//   7. handles getFn returning null (entry not cached)
//   8. surfaces errors thrown by getFn
//   9. tolerates getEntryFn throwing (still emits with fallback version)
//  10. detaches event subscription on cancel

import 'dart:async';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/types.dart';
import 'package:media_cache/src/watch_stream.dart';

CachedMedia _result({
  String src = '/cache/foo.bin',
  int sizeBytes = 100,
  String cacheKey = 'foo',
  bool fromCache = true,
}) => CachedMedia(
  src: src,
  fromCache: fromCache,
  sizeBytes: sizeBytes,
  cacheKey: cacheKey,
);

CacheEntry _entry({
  String cacheKey = 'foo',
  int cachedBytes = 100,
  int lastAccessedAt = 1000,
}) => CacheEntry(
  cacheKey: cacheKey,
  url: 'https://example.com/foo',
  totalSize: cachedBytes,
  cachedBytes: cachedBytes,
  complete: true,
  createdAt: 0,
  lastAccessedAt: lastAccessedAt,
  expiresAt: 0,
);

CacheEvent _revalidated(String cacheKey) => CacheEvent(
  type: EventType.entryRevalidated,
  cacheKey: cacheKey,
  sizeBytes: 0,
  percent: 0,
);

void main() {
  group('buildWatchStream', () {
    test('emits loading=true initially, then resolved snapshot', () async {
      final emitted = <CachedMediaState>[];
      final stream = buildWatchStream(
        url: 'https://example.com/foo',
        initialOpts: const GetOptions(),
        getFn: (_, _) async => _result(),
        getEntryFn: (_) async => _entry(cachedBytes: 100, lastAccessedAt: 1000),
        eventStreamFn: () => const Stream<CacheEvent>.empty(),
      );

      final sub = stream.listen(emitted.add);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await sub.cancel();

      expect(emitted, hasLength(2));
      expect(emitted[0].loading, true);
      expect(emitted[0].status, HandleStatus.downloading);
      expect(emitted[0].src, isNull);
      expect(emitted[1].loading, false);
      expect(emitted[1].status, HandleStatus.cached);
      expect(emitted[1].src, '/cache/foo.bin');
      expect(emitted[1].version, '100:1000');
      expect(emitted[1].sizeBytes, 100);
    });

    test(
      're-emits with new version on entryRevalidated for matching key',
      () async {
        final emitted = <CachedMediaState>[];
        final eventCtrl = StreamController<CacheEvent>.broadcast();
        var entryVersion = 0;
        final stream = buildWatchStream(
          url: 'https://example.com/foo',
          initialOpts: const GetOptions(),
          getFn: (_, _) async => _result(),
          getEntryFn: (_) async {
            entryVersion += 1;
            // First call: 100:1000 - second: 200:2000 (simulates 200 swap +
            // touch).
            return _entry(
              cachedBytes: entryVersion == 1 ? 100 : 200,
              lastAccessedAt: entryVersion == 1 ? 1000 : 2000,
            );
          },
          eventStreamFn: () => eventCtrl.stream,
        );

        final sub = stream.listen(emitted.add);
        await Future<void>.delayed(const Duration(milliseconds: 10));
        eventCtrl.add(_revalidated('foo'));
        await Future<void>.delayed(const Duration(milliseconds: 10));

        // 4 emissions now: downloading → cached → revalidating → revalidated.
        // The transient `revalidating` snapshot keeps the previous (src,
        // version) pair so consumers don't lose their image while a fresh
        // resolution is in flight.
        expect(emitted, hasLength(4));
        expect(emitted[0].status, HandleStatus.downloading);
        expect(emitted[1].status, HandleStatus.cached);
        expect(emitted[1].version, '100:1000');
        expect(emitted[2].status, HandleStatus.revalidating);
        expect(emitted[2].loading, true);
        expect(emitted[2].src, '/cache/foo.bin');
        expect(emitted[2].version, '100:1000');
        expect(emitted[3].status, HandleStatus.revalidated);
        expect(emitted[3].version, '200:2000');
        expect(emitted[3].src, '/cache/foo.bin');

        await sub.cancel();
        await eventCtrl.close();
      },
    );

    test(
      'falls back to `cached` when revalidation is a no-op (304 TTL refresh)',
      () async {
        // Same `cachedBytes:lastAccessedAt` before and after - i.e. the
        // server returned 304 and only the TTL got bumped, but the version
        // stamp didn't move. We still emit a snapshot (so consumers can
        // observe the touch via metadata if they want), but the status
        // reverts to `cached` rather than `revalidated`. This matches the
        // web `Handle` and avoids spurious "fresh bytes!" UI flashes.
        final emitted = <CachedMediaState>[];
        final eventCtrl = StreamController<CacheEvent>.broadcast();
        final stream = buildWatchStream(
          url: 'https://example.com/foo',
          initialOpts: const GetOptions(),
          getFn: (_, _) async => _result(),
          getEntryFn: (_) async =>
              _entry(cachedBytes: 100, lastAccessedAt: 1000),
          eventStreamFn: () => eventCtrl.stream,
        );

        final sub = stream.listen(emitted.add);
        await Future<void>.delayed(const Duration(milliseconds: 10));
        eventCtrl.add(_revalidated('foo'));
        await Future<void>.delayed(const Duration(milliseconds: 10));

        expect(emitted, hasLength(4));
        expect(emitted[3].status, HandleStatus.cached);
        expect(emitted[3].version, '100:1000');

        await sub.cancel();
        await eventCtrl.close();
      },
    );

    test('ignores entryRevalidated for non-matching keys', () async {
      final emitted = <CachedMediaState>[];
      final eventCtrl = StreamController<CacheEvent>.broadcast();
      final stream = buildWatchStream(
        url: 'https://example.com/foo',
        initialOpts: const GetOptions(),
        getFn: (_, _) async => _result(cacheKey: 'foo'),
        getEntryFn: (_) async => _entry(),
        eventStreamFn: () => eventCtrl.stream,
      );

      final sub = stream.listen(emitted.add);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      eventCtrl.add(_revalidated('other-key'));
      eventCtrl.add(_revalidated('also-other'));
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(emitted, hasLength(2)); // no extra emission
      await sub.cancel();
      await eventCtrl.close();
    });

    test('ignores non-revalidation events', () async {
      final emitted = <CachedMediaState>[];
      final eventCtrl = StreamController<CacheEvent>.broadcast();
      final stream = buildWatchStream(
        url: 'https://example.com/foo',
        initialOpts: const GetOptions(),
        getFn: (_, _) async => _result(),
        getEntryFn: (_) async => _entry(),
        eventStreamFn: () => eventCtrl.stream,
      );

      final sub = stream.listen(emitted.add);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      eventCtrl.add(
        const CacheEvent(
          type: EventType.cacheHit,
          cacheKey: 'foo',
          sizeBytes: 0,
          percent: 0,
        ),
      );
      eventCtrl.add(
        const CacheEvent(
          type: EventType.downloadCompleted,
          cacheKey: 'foo',
          sizeBytes: 0,
          percent: 0,
        ),
      );
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(emitted, hasLength(2));
      await sub.cancel();
      await eventCtrl.close();
    });

    test(
      'does not call getFn on revalidation; reads metadata via getEntryFn',
      () async {
        // Earlier versions re-issued `getFn` with `cacheOnly` on every
        // `entryRevalidated`. That fails on the common SWR case where
        // entries carry `Cache-Control: max-age=0` (the strict `cacheOnly`
        // strategy refuses expired entries even when bytes exist on disk).
        // The watcher now does a metadata-only re-emit: no `getFn` call,
        // just a fresh `getEntryFn` to update the version stamp. The src
        // captured during the initial resolve is reused (it's stable
        // across revalidation: same key → same on-disk file).
        var getCalls = 0;
        var entryCalls = 0;
        final eventCtrl = StreamController<CacheEvent>.broadcast();
        final stream = buildWatchStream(
          url: 'https://example.com/foo',
          initialOpts: const GetOptions(strategy: CacheStrategy.networkFirst),
          getFn: (_, opts) async {
            getCalls += 1;
            return _result();
          },
          getEntryFn: (_) async {
            entryCalls += 1;
            return _entry();
          },
          eventStreamFn: () => eventCtrl.stream,
        );

        final sub = stream.listen((_) {});
        await Future<void>.delayed(const Duration(milliseconds: 10));
        expect(getCalls, 1);
        expect(entryCalls, 1);

        eventCtrl.add(_revalidated('foo'));
        await Future<void>.delayed(const Duration(milliseconds: 10));

        expect(
          getCalls,
          1,
          reason: 'getFn must not fire again on revalidation',
        );
        expect(
          entryCalls,
          2,
          reason: 'getEntryFn must fire to refresh metadata',
        );

        await sub.cancel();
        await eventCtrl.close();
      },
    );

    test('emits empty resolved state when getFn returns null', () async {
      final emitted = <CachedMediaState>[];
      final stream = buildWatchStream(
        url: 'https://example.com/missing',
        initialOpts: const GetOptions(),
        getFn: (_, _) async => null,
        getEntryFn: (_) async => null,
        eventStreamFn: () => const Stream<CacheEvent>.empty(),
      );

      final sub = stream.listen(emitted.add);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await sub.cancel();

      expect(emitted, hasLength(2));
      expect(emitted[0].loading, true);
      expect(emitted[1].loading, false);
      expect(emitted[1].src, isNull);
      expect(emitted[1].version, isNull);
      expect(emitted[1].error, isNull);
    });

    test('surfaces errors thrown by getFn', () async {
      final emitted = <CachedMediaState>[];
      final stream = buildWatchStream(
        url: 'https://example.com/foo',
        initialOpts: const GetOptions(),
        getFn: (_, _) async => throw StateError('network down'),
        getEntryFn: (_) async => null,
        eventStreamFn: () => const Stream<CacheEvent>.empty(),
      );

      final sub = stream.listen(emitted.add);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await sub.cancel();

      expect(emitted, hasLength(2));
      expect(emitted[0].loading, true);
      expect(emitted[1].loading, false);
      expect(emitted[1].src, isNull);
      expect(emitted[1].error, contains('network down'));
    });

    test(
      'tolerates getEntryFn throwing - still emits with fallback version',
      () async {
        final emitted = <CachedMediaState>[];
        final stream = buildWatchStream(
          url: 'https://example.com/foo',
          initialOpts: const GetOptions(),
          getFn: (_, _) async => _result(sizeBytes: 555),
          getEntryFn: (_) async => throw StateError('entry read failed'),
          eventStreamFn: () => const Stream<CacheEvent>.empty(),
        );

        final sub = stream.listen(emitted.add);
        await Future<void>.delayed(const Duration(milliseconds: 10));
        await sub.cancel();

        expect(emitted, hasLength(2));
        expect(emitted[1].src, '/cache/foo.bin');
        expect(emitted[1].version, '555:0'); // fallback ${sizeBytes}:0
        expect(emitted[1].error, isNull);
      },
    );

    test(
      'falls back to size-only version when getEntryFn returns null',
      () async {
        final emitted = <CachedMediaState>[];
        final stream = buildWatchStream(
          url: 'https://example.com/foo',
          initialOpts: const GetOptions(),
          getFn: (_, _) async => _result(sizeBytes: 777),
          getEntryFn: (_) async => null,
          eventStreamFn: () => const Stream<CacheEvent>.empty(),
        );

        final sub = stream.listen(emitted.add);
        await Future<void>.delayed(const Duration(milliseconds: 10));
        await sub.cancel();

        expect(emitted[1].version, '777:0');
      },
    );

    test('cancel detaches the entryRevalidated subscription', () async {
      final emitted = <CachedMediaState>[];
      final eventCtrl = StreamController<CacheEvent>.broadcast();
      final stream = buildWatchStream(
        url: 'https://example.com/foo',
        initialOpts: const GetOptions(),
        getFn: (_, _) async => _result(),
        getEntryFn: (_) async => _entry(),
        eventStreamFn: () => eventCtrl.stream,
      );

      final sub = stream.listen(emitted.add);
      await Future<void>.delayed(const Duration(milliseconds: 10));
      await sub.cancel();

      // After cancel, subsequent events must not produce emissions.
      eventCtrl.add(_revalidated('foo'));
      eventCtrl.add(_revalidated('foo'));
      await Future<void>.delayed(const Duration(milliseconds: 10));

      expect(emitted, hasLength(2));
      // The broadcast controller has no listeners after cancel.
      expect(eventCtrl.hasListener, false);
      await eventCtrl.close();
    });

    test(
      'observedKey tracks the key returned by getFn (per-request cacheKey)',
      () async {
        final cacheKeyArgsUsed = <String>[];
        final eventCtrl = StreamController<CacheEvent>.broadcast();
        final stream = buildWatchStream(
          url: 'https://example.com/foo?signed=abc',
          // User passes an explicit cacheKey distinct from the URL - getFn
          // honours it and the watcher must filter events on the returned key,
          // not the raw URL.
          initialOpts: const GetOptions(cacheKey: 'stable-key'),
          getFn: (_, _) async => _result(cacheKey: 'stable-key'),
          getEntryFn: (k) async {
            cacheKeyArgsUsed.add(k);
            return _entry(cacheKey: k);
          },
          eventStreamFn: () => eventCtrl.stream,
        );

        final emitted = <CachedMediaState>[];
        final sub = stream.listen(emitted.add);
        await Future<void>.delayed(const Duration(milliseconds: 10));

        // Event keyed on the URL - must be ignored.
        eventCtrl.add(_revalidated('https://example.com/foo?signed=abc'));
        // Event keyed on cacheKey - must trigger re-emission.
        eventCtrl.add(_revalidated('stable-key'));
        await Future<void>.delayed(const Duration(milliseconds: 10));

        // 4 emissions: downloading + cached + revalidating + revalidated/cached.
        expect(emitted, hasLength(4));
        expect(cacheKeyArgsUsed, ['stable-key', 'stable-key']);
        await sub.cancel();
        await eventCtrl.close();
      },
    );
  });
}
