/// Integration tests for the Flutter `Handle` (returned by
/// `MediaCache.getLive(...)` / `MediaCache.getHandle(...)`).
///
/// Cross-platform parity for the unified Handle surface introduced
/// 2026-05-05 (see `PRE_RELEASE_AUDIT.md` §P). The Flutter binding is
/// the deliberate exception to the "cache.get returns a Handle" rule:
/// `cache.get(...)` keeps its `Future<CachedMedia?>` shape, and the
/// observable Handle is exposed via `cache.getLive(...)` (alias
/// `cache.getHandle(...)`). The same behavioural assertions made on
/// Swift `HandleTests.swift`, Kotlin `HandleE2ETest.kt`, and the RN /
/// Capacitor E2E suites run here against the Dart binding, against a
/// real Android / iOS plugin + native engine.
///
/// Run with:
///   flutter test integration_test/handle_test.dart
///
/// Or for a specific platform:
///   flutter test integration_test/handle_test.dart -d <device_id>
import 'dart:async';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

// Hits `__delay_ms=N` so progress / cancel races have a non-trivial
// window to land in. `/image/a` is 20 KB, `/image/c` is 30 KB -
// see `test-server/index.js`.
String urlA({int delayMs = 0}) =>
    delayMs == 0 ? '$_testServerBase/image/a' : '$_testServerBase/image/a?__delay_ms=$delayMs';
String urlC({int delayMs = 0}) =>
    delayMs == 0 ? '$_testServerBase/image/c' : '$_testServerBase/image/c?__delay_ms=$delayMs';

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late MediaCache cache;
  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_handle_test';

    final testDir = Directory(basePath);
    if (testDir.existsSync()) {
      testDir.deleteSync(recursive: true);
    }
  });

  setUp(() async {
    cache = await MediaCache.create(
      CacheConfig(
        basePath: basePath,
        maxSizeBytes: 50 * 1024 * 1024,
        maxConcurrentDownloads: 4,
        logLevel: LogLevel.debug,
      ),
    );
    // Each test starts from a clean slate so cache-hit semantics don't
    // leak between cases (e.g. the cancel test relies on the URL not
    // being already cached).
    await cache.clear();
  });

  tearDown(() async {
    await cache.dispose();
  });

  // ─── Sanity: `cache.get(...)` is unchanged (Flutter divergence) ──

  group('cache.get vs cache.getLive', () {
    testWidgets('cache.get(url) still returns Future<CachedMedia?>',
        (tester) async {
      final result = await cache.get(urlA());
      expect(result, isNotNull);
      expect(result!.fromCache, isFalse);
      expect(result.sizeBytes, greaterThan(0));
    });

    testWidgets('cache.getLive(url) returns a Handle',
        (tester) async {
      final handle = cache.getLive(urlA());
      expect(handle, isA<Handle>());
      // `cacheKey` is sync and stable from the moment the handle is
      // created - used for per-key event filtering before the fetch
      // resolves.
      expect(handle.cacheKey, isNotEmpty);
      final entry = await handle.asFuture;
      expect(entry, isNotNull);
      // The resolved entry's key matches the synchronous key.
      expect(entry!.cacheKey, equals(handle.cacheKey));
      handle.dispose();
    });

    testWidgets('cache.getHandle is an alias for cache.getLive',
        (tester) async {
      // Pin the alias contract: same `cacheKey` for the same input,
      // independent of which entry point you call. Keeps the
      // configurator's "you can call either" promise honest.
      final h1 = cache.getLive(urlA());
      final h2 = cache.getHandle(urlA());
      expect(h1.cacheKey, equals(h2.cacheKey));
      h1.dispose();
      h2.dispose();
    });
  });

  // ─── handle.on / once / onChange ──────────────────────────────────

  group('handle.on / once / onChange', () {
    testWidgets('on(downloadProgress) fires per-key with byte fields',
        (tester) async {
      final handle = cache.getLive(urlC(delayMs: 200));
      final events = <CacheEvent>[];
      final off = handle.on(EventType.downloadProgress, events.add);

      await handle.asFuture;
      // Give the lifecycle stream a tick to drain - the final
      // `downloadProgress` can arrive after the future resolves on
      // some plugin paths.
      await Future<void>.delayed(const Duration(milliseconds: 50));
      off();

      // Zero events tolerated on impossibly-fast platforms; what we
      // pin is "every event we DID get matches this key", and the
      // payload carries `bytesReceived` / `totalBytes` (added
      // 2026-05-05 across iOS, Android, web - see TEST_MATRIX §15c).
      for (final e in events) {
        expect(e.cacheKey, equals(handle.cacheKey));
        expect(e.type, equals(EventType.downloadProgress));
      }
      // If we got at least one event, at least one of them should
      // have non-zero bytes - otherwise the wire-format regressed.
      if (events.isNotEmpty) {
        final anyBytes = events.any((e) => e.bytesReceived > 0);
        expect(anyBytes, isTrue,
            reason: 'downloadProgress events must carry bytesReceived');
      }

      handle.dispose();
    });

    testWidgets('once(downloadCompleted) resolves on terminal event',
        (tester) async {
      final handle = cache.getLive(urlA(delayMs: 50));
      final completedFuture = handle.once(
        EventType.downloadCompleted,
        timeout: const Duration(seconds: 10),
      );
      // Race the awaited entry against `once`. Both should fire.
      final entry = await handle.asFuture;
      final completedEvent = await completedFuture;

      expect(entry, isNotNull);
      expect(completedEvent.type, equals(EventType.downloadCompleted));
      expect(completedEvent.cacheKey, equals(handle.cacheKey));
      expect(completedEvent.cacheKey, equals(entry!.cacheKey));

      handle.dispose();
    });

    testWidgets('on does NOT receive events for other keys',
        (tester) async {
      // Two concurrent downloads - each handle's listener should only
      // see its own key's events. This exercises the per-key filter
      // inside `Handle.on`, which is the cross-platform
      // contract we promise (no listener-side comparison runs in user
      // code - every binding handles it internally).
      final hA = cache.getLive(urlA(delayMs: 100));
      final hC = cache.getLive(urlC(delayMs: 100));

      final eventsA = <CacheEvent>[];
      final eventsC = <CacheEvent>[];
      final offA = hA.on(EventType.downloadProgress, eventsA.add);
      final offC = hC.on(EventType.downloadProgress, eventsC.add);

      await Future.wait([hA.asFuture, hC.asFuture]);
      await Future<void>.delayed(const Duration(milliseconds: 50));
      offA();
      offC();

      // Whatever events landed, they must be partitioned by key. If
      // either listener sees a foreign key, the per-key filter has
      // regressed.
      expect(
        eventsA.every((e) => e.cacheKey == hA.cacheKey),
        isTrue,
        reason: 'handle A leaked events for other keys',
      );
      expect(
        eventsC.every((e) => e.cacheKey == hC.cacheKey),
        isTrue,
        reason: 'handle C leaked events for other keys',
      );

      hA.dispose();
      hC.dispose();
    });

    testWidgets('onChange fires for downloading → cached transition',
        (tester) async {
      final handle = cache.getLive(urlA(delayMs: 50));
      final transitions = <HandleStatus>[];
      // `onChange` fires *immediately* with the current state and
      // again on every observable transition. Mirrors `onChange` on
      // every other binding's Handle.
      final off = handle.onChange((s) => transitions.add(s.status));
      await handle.asFuture;
      // Final `cached` transition fires through the broadcast stream
      // after the future resolves - give it a tick to land.
      await Future<void>.delayed(const Duration(milliseconds: 100));
      off();
      handle.dispose();

      expect(
        transitions.contains(HandleStatus.downloading),
        isTrue,
        reason: 'onChange must fire with downloading status while loading',
      );
      expect(
        transitions.contains(HandleStatus.cached),
        isTrue,
        reason: 'onChange must fire with cached status after resolution',
      );
    });
  });

  // ─── handle.cancel / setPriority ───────────────────────────────────

  group('handle.cancel / setPriority', () {
    testWidgets('cancel() flips status to cancelled (non-blocking)',
        (tester) async {
      // 2-second artificial delay so the cancel actually races the
      // download. Native side aborts asynchronously; what we pin is
      // the synchronous Dart-side contract: status flips immediately,
      // `loading` becomes false.
      final handle = cache.getLive(urlC(delayMs: 2000));
      expect(handle.status, equals(HandleStatus.downloading));
      expect(handle.loading, isTrue);

      handle.cancel();
      // Cancel is non-blocking - the post-cancel status must be
      // observable synchronously, before we await anything.
      expect(handle.status, equals(HandleStatus.cancelled));
      expect(handle.loading, isFalse);
      expect(handle.error, equals('cancelled'));

      // Await the underlying future - Dart has no `CancellationError`
      // analogue, so we don't assert on what `asFuture` resolves to;
      // the contract is observable state, not future shape.
      try {
        await handle.asFuture.timeout(const Duration(seconds: 5));
      } catch (_) {
        // Tolerated - the native side may have rejected.
      }

      handle.dispose();
    });

    testWidgets('cancel() is idempotent', (tester) async {
      final handle = cache.getLive(urlA(delayMs: 200));
      handle.cancel();
      handle.cancel(); // must not throw
      handle.cancel();
      expect(handle.status, equals(HandleStatus.cancelled));
      handle.dispose();
    });

    testWidgets('setPriority accepts every priority literal without throwing',
        (tester) async {
      // The native channels (iOS / Android) honour this; the desktop
      // FFI path is a documented no-op (see PRE_RELEASE_AUDIT §P,
      // "Open follow-ups"). What we pin here is that the Dart-side
      // call is non-throwing across all four priorities, so app code
      // can call it unconditionally without try/catch.
      final handle = cache.getLive(urlA(delayMs: 200));
      handle.setPriority(DownloadPriority.high);
      handle.setPriority(DownloadPriority.normal);
      handle.setPriority(DownloadPriority.low);
      handle.setPriority(DownloadPriority.background);
      final entry = await handle.asFuture;
      expect(entry, isNotNull);
      handle.dispose();
    });
  });

  // ─── Throttling (every / leading / trailing) ───────────────────────

  group('handle.on throttling', () {
    testWidgets('every:200 caps the rate of progress deliveries',
        (tester) async {
      // The throttler's contract: successive non-terminal deliveries
      // must be ≥ `everyMs` ms apart. The leading delivery and any
      // terminal-bypass deliveries don't have to obey, so we only
      // check internal gaps. Same logic implemented on every binding.
      final handle = cache.getLive(urlC(delayMs: 400));
      final stamps = <DateTime>[];
      final off = handle.on(
        EventType.downloadProgress,
        (_) => stamps.add(DateTime.now()),
        options: const SubscribeOptions(everyMs: 200),
      );
      await handle.asFuture;
      off();
      handle.dispose();

      // Need at least 2 events to compute a gap; otherwise the test
      // is vacuously true (the throttler can't violate its contract
      // with a single delivery).
      if (stamps.length >= 2) {
        for (var i = 1; i < stamps.length; i++) {
          final gapMs = stamps[i].difference(stamps[i - 1]).inMilliseconds;
          expect(
            gapMs >= 150,
            isTrue,
            reason: 'progress deliveries closer than 150 ms violate everyMs:200 (gap=$gapMs)',
          );
        }
      }
    });
  });

  // ─── Subscription-driven producer cadence (retune / relax) ─────────
  //
  // The throttle case above proves a *subscription* filters its own
  // view. This one proves the *native producer* itself retunes: a
  // coarse cache-wide default (5 s) is tightened by a fine
  // `handle.on(everyMs)` subscription, and the effect is visible to a
  // RAW sibling that requested no cadence of its own - so the extra
  // ticks can only come from the source emit rate, not consumer-side
  // filtering. Drives the full Dart → MethodChannel → native producer
  // path. Mirrors Swift `testProgressCadence_*`, Kotlin
  // `handleCadence_*`, RN / Capacitor `handle-cadence-retune`, and the
  // JS `progress-cadence-e2e.test.ts` suite.
  group('handle.on producer cadence', () {
    testWidgets('fine everyMs retunes the native producer for a raw sibling',
        (tester) async {
      final coarse = await MediaCache.create(
        CacheConfig(
          basePath: '$basePath/cadence',
          maxSizeBytes: 50 * 1024 * 1024,
          maxConcurrentDownloads: 4,
          // Coarse default: on its own `downloadProgress` collapses to
          // leading + terminal for the whole download.
          downloadProgressIntervalMs: 5000,
        ),
      );
      await coarse.clear();

      // ~1.17 MB paced in the test-server's 16 KB chunks (~70 producer
      // ticks) so the coarse/fine separation is unambiguous. Distinct
      // `__cad` tokens → distinct cache keys → each phase re-downloads.
      String paced(String tok) =>
          '$_testServerBase/media/testvideo-faststart.mp4'
          '?__throttle_kbps=16000&__cad=$tok';

      Future<int> countRawTicks(String url, {required bool withFine}) async {
        final handle = coarse.getLive(url);
        var raw = 0;
        final offRaw = handle.on(EventType.downloadProgress, (_) => raw++);
        // Fine sibling on the SAME key retunes the producer to ~1 ms.
        final offFine = withFine
            ? handle.on(
                EventType.downloadProgress,
                (_) {},
                options: const SubscribeOptions(everyMs: 1),
              )
            : null;
        await handle.asFuture;
        // Drain any post-future ticks before snapshotting.
        await Future<void>.delayed(const Duration(milliseconds: 80));
        offRaw();
        offFine?.call();
        handle.dispose();
        return raw;
      }

      final baseline = await countRawTicks(paced('base'), withFine: false);
      final retuned = await countRawTicks(paced('fine'), withFine: true);
      // After the fine sibling above is disposed, the producer relaxes:
      // a fresh raw-only download collapses back toward the baseline.
      final relaxed = await countRawTicks(paced('relax'), withFine: false);

      await coarse.dispose();

      expect(
        retuned > baseline,
        isTrue,
        reason: 'fine everyMs must retune the producer so the raw sibling '
            'sees more ticks (baseline=$baseline retuned=$retuned)',
      );
      expect(
        relaxed < retuned,
        isTrue,
        reason: 'producer must relax after the fine subscriber leaves '
            '(relaxed=$relaxed retuned=$retuned)',
      );
    });
  });
}
