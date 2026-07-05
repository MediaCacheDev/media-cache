/// Video playback integration tests for flutter_media_cache.
///
/// Mirrors the RN (`test-app-rn`) and Capacitor (`test-app-ionic`) video op sets
/// so the same §V1/V2/V7 cases run through the Flutter stack:
/// Dart `CachedVideoPlayerController` → MethodChannel → Kotlin/Swift plugin →
/// native ExoPlayer / AVPlayer → C++ libmediacache.
///
/// The event-emission rework's payoff proven here: `cache.cacheProgressStream(url)`
/// delivers `CacheProgress` as a real, gated PUSH sourced from the core
/// `EventType.cacheProgress` (no polling), keyed on the resolved cacheKey — the
/// same contract RN's Detox V7.7 and Capacitor's Maestro V7.7 prove on their
/// native cores.
///
/// Real decodable media is served by the Node test-server's /media/* route
/// (scripts/generate_test_media.sh). The native player decodes headless (its
/// texture/surface is created in `initialize()`), so no widget needs to be
/// pumped — the controller drives playback and position advances regardless.
///
/// Run with:
///   flutter test integration_test/video_playback_test.dart
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:flutter_media_cache/flutter_media_cache.dart' hide VideoDownloadMode;
import 'package:flutter_cached_video_player/flutter_cached_video_player.dart';

// Android emulator reaches the host loopback via 10.0.2.2; iOS simulator uses
// localhost. Matches `_testServerBase` in media_cache_test.dart.
final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

// ── Fixtures (ground-truth bytes/mime from the fixture manifest.json) ─────────
const _faststart = 'testvideo-faststart.mp4';
const _slowstart = 'testvideo-slowstart.mp4';
const _webm = 'testvideo.webm';
const _faststartBytes = 1172481;

String _mediaUrl(String file, [int? throttleKbps]) =>
    '$_testServerBase/media/$file${throttleKbps != null ? '?__throttle_kbps=$throttleKbps' : ''}';

/// The server request-path a fixture is fetched under (for /_ranges accounting).
String _mediaPath(String file) => '/media/$file';

// ── Test-server control plane (dart:io HttpClient; native, no CORS/mixed-content) ──
Future<String> _httpGet(String path) async {
  final client = HttpClient();
  try {
    final req = await client.getUrl(Uri.parse('$_testServerBase$path'));
    final resp = await req.close();
    return resp.transform(utf8.decoder).join();
  } finally {
    client.close(force: true);
  }
}

Future<void> _httpPost(String path) async {
  final client = HttpClient();
  try {
    final req = await client.postUrl(Uri.parse('$_testServerBase$path'));
    await req.close();
  } finally {
    client.close(force: true);
  }
}

Future<void> _ctlReset() async {
  try {
    await _httpPost('/_ranges/reset');
    await _httpPost('/_counts/reset');
  } catch (_) {}
}

/// Number of Range requests the server saw for URLs starting with `prefix`.
Future<int> _ctlRangeReqCount(String prefix) async {
  try {
    final body =
        await _httpGet('/_ranges?prefix=${Uri.encodeQueryComponent(prefix)}');
    final j = jsonDecode(body) as Map<String, dynamic>;
    final ranges = j['ranges'];
    return ranges is List ? ranges.length : 0;
  } catch (_) {
    return -1;
  }
}

Future<void> _ctlBlackhole(bool on) async {
  try {
    await _httpPost('/_blackhole?on=${on ? 1 : 0}');
  } catch (_) {}
}

/// Accumulated video observations (mirrors RN/Capacitor `VideoEvents`).
class _VidEvents {
  bool loaded = false;
  double durationSec = 0;
  double maxTimeSec = 0;
  List<ByteRange> ranges = [];
  int totalSize = 0;
  int cachedBytes = 0;
  int progressCount = 0;
  bool progressMonotonic = true; // cachedBytes never decreased across pushes
  bool percentInRange = true; // every push's percent stayed within [0, 100]

  int get firstStart => ranges.isNotEmpty ? ranges.first.start : -1;
}

Future<bool> _waitFor(bool Function() pred, Duration timeout) async {
  final sw = Stopwatch()..start();
  while (sw.elapsed < timeout) {
    if (pred()) return true;
    await Future.delayed(const Duration(milliseconds: 100));
  }
  return pred();
}

/// Drive a real `CachedVideoPlayerController` (headless — no widget pump needed),
/// wiring the push `cacheProgressStream` + controller value into a `_VidEvents`,
/// and guarantee `dispose` + stream cancel before returning.
Future<T> _withVideo<T>(
  MediaCache cache, {
  required String url,
  bool download = false,
  VideoDownloadMode downloadMode = VideoDownloadMode.progressive,
  required Future<T> Function(_VidEvents events, CachedVideoPlayerController c)
      driver,
}) async {
  final events = _VidEvents();
  final sub = cache.cacheProgressStream(url).listen((p) {
    events.progressCount += 1;
    // Compare against the previously stored value *before* overwriting.
    if (p.cachedBytes < events.cachedBytes) events.progressMonotonic = false;
    if (p.percent < 0 || p.percent > 100) events.percentInRange = false;
    events.ranges = p.ranges;
    if (p.totalSize > 0) events.totalSize = p.totalSize;
    events.cachedBytes = p.cachedBytes;
  });
  final controller = download
      ? CachedVideoPlayerController.download(cache: cache, url: url)
      : CachedVideoPlayerController(
          cache: cache, url: url, downloadMode: downloadMode);
  controller.addListener(() {
    final v = controller.value;
    if (v.duration > Duration.zero) {
      events.loaded = true;
      events.durationSec = v.duration.inMilliseconds / 1000.0;
    }
    final t = v.position.inMilliseconds / 1000.0;
    if (t > events.maxTimeSec) events.maxTimeSec = t;
  });
  try {
    await controller.initialize();
    controller.play();
    return await driver(events, controller);
  } finally {
    controller.dispose();
    await sub.cancel();
  }
}

/// Fully cache an asset by streaming it in `full` mode until the whole file has
/// landed. Used to prime warm/offline replay ops (mirrors RN `primeFullyCached`).
Future<void> _primeFullyCached(MediaCache cache, String url) async {
  await _withVideo(
    cache,
    url: url,
    downloadMode: VideoDownloadMode.full,
    driver: (events, c) async {
      await _waitFor(
        () => events.totalSize > 0 && events.cachedBytes >= events.totalSize,
        const Duration(seconds: 45),
      );
    },
  );
}

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late MediaCache cache;
  late String basePath;

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_video_test';
    final testDir = Directory(basePath);
    if (testDir.existsSync()) testDir.deleteSync(recursive: true);
  });

  setUp(() async {
    cache = await MediaCache.create(
      config: CacheConfig(
        basePath: basePath,
        maxSizeBytes: 100 * 1024 * 1024,
        maxConcurrentDownloads: 4,
        debug: true,
      ),
    );
  });

  tearDown(() async {
    await _ctlBlackhole(false); // defensive: never leave the route dead
    await cache.dispose();
  });

  group('Video playback', () {
    // V1.1 — cold progressive stream: ranges grow from 0, playback advances.
    testWidgets('V1.1 cold progressive stream', (tester) async {
      await cache.clear();
      await _ctlReset();
      await _withVideo(
        cache,
        url: _mediaUrl(_faststart),
        driver: (events, c) async {
          final live = await _waitFor(
            () => events.maxTimeSec >= 2 && events.ranges.isNotEmpty,
            const Duration(seconds: 30),
          );
          expect(live, isTrue, reason: 'playback did not advance / no ranges');
          expect(events.loaded, isTrue);
          expect(events.ranges, isNotEmpty);
        },
      );
    });

    // V7.7 — cacheProgress push parity. Same invariants as the RN/Capacitor
    // V7.7 op: a gated PUSH sequence with monotonic cachedBytes, ranges from
    // byte 0, percent in [0, 100]. Regression guard for poll-vs-subscribe /
    // URL-key-vs-cacheKey drift on the streaming path.
    testWidgets('V7.7 cacheProgress push parity', (tester) async {
      await cache.clear();
      await _ctlReset();
      await _withVideo(
        cache,
        url: _mediaUrl(_faststart),
        driver: (events, c) async {
          final live = await _waitFor(
            () =>
                events.maxTimeSec >= 2 &&
                events.progressCount > 0 &&
                events.ranges.isNotEmpty,
            const Duration(seconds: 30),
          );
          expect(live, isTrue);
          expect(events.loaded, isTrue);
          expect(events.progressCount, greaterThan(0),
              reason: 'no cacheProgress push arrived');
          expect(events.progressMonotonic, isTrue,
              reason: 'cachedBytes decreased across pushes');
          expect(events.percentInRange, isTrue,
              reason: 'percent left [0, 100]');
          expect(events.firstStart, 0, reason: 'ranges did not start at byte 0');
        },
      );
    });

    // V1.2 — warm replay, network alive: 0 new media requests.
    testWidgets('V1.2 warm replay (0 media requests)', (tester) async {
      await cache.clear();
      await _primeFullyCached(cache, _mediaUrl(_faststart));
      await _ctlReset();
      await _withVideo(
        cache,
        url: _mediaUrl(_faststart),
        driver: (events, c) async {
          final live =
              await _waitFor(() => events.maxTimeSec >= 2, const Duration(seconds: 30));
          expect(live, isTrue);
          final reqs = await _ctlRangeReqCount(_mediaPath(_faststart));
          expect(reqs, 0, reason: 'warm replay issued $reqs media requests');
        },
      );
    });

    // V1.3 — warm replay, network DEAD (blackhole): cached span still plays.
    testWidgets('V1.3 offline replay', (tester) async {
      await cache.clear();
      await _primeFullyCached(cache, _mediaUrl(_faststart));
      await _ctlReset();
      await _ctlBlackhole(true);
      try {
        await _withVideo(
          cache,
          url: _mediaUrl(_faststart),
          driver: (events, c) async {
            final live = await _waitFor(
                () => events.maxTimeSec >= 2, const Duration(seconds: 30));
            expect(live, isTrue,
                reason: 'cached span did not replay with network dead');
          },
        );
      } finally {
        await _ctlBlackhole(false);
      }
    });

    // V1.4 — non-faststart (moov-last) still decodes.
    testWidgets('V1.4 moov-last MP4', (tester) async {
      await cache.clear();
      await _withVideo(
        cache,
        url: _mediaUrl(_slowstart),
        driver: (events, c) async {
          final live =
              await _waitFor(() => events.maxTimeSec >= 2, const Duration(seconds: 30));
          expect(live, isTrue);
        },
      );
    });

    // V1.6 — WebM (VP9). Decodes on Android; iOS AVPlayer has no native VP9
    // guarantee, so a non-decode there is a documented graceful failure (the
    // test completing without a crash is the proof).
    testWidgets('V1.6 WebM (VP9)', (tester) async {
      await cache.clear();
      await _withVideo(
        cache,
        url: _mediaUrl(_webm),
        driver: (events, c) async {
          await _waitFor(() => events.maxTimeSec >= 2, const Duration(seconds: 30));
          final decoded = events.maxTimeSec >= 2;
          if (!Platform.isIOS) {
            expect(decoded, isTrue, reason: 'WebM should decode off iOS');
          }
          // iOS: no assertion — reaching here without a crash is the verdict.
        },
      );
    });

    // V2.1 — download-then-play: get() fully downloads, then playback runs off
    // the local file (0 media requests during play).
    testWidgets('V2.1 download-then-play', (tester) async {
      await cache.clear();
      final url = _mediaUrl(_faststart);
      await _withVideo(
        cache,
        url: url,
        download: true,
        driver: (events, c) async {
          final loaded =
              await _waitFor(() => events.loaded, const Duration(seconds: 30));
          expect(loaded, isTrue);
          expect(await cache.has(url), isTrue);
          final entry = await cache.getEntry(url);
          expect(entry?.totalSize, _faststartBytes);
          await _ctlReset();
          final live =
              await _waitFor(() => events.maxTimeSec >= 2, const Duration(seconds: 30));
          expect(live, isTrue);
          final reqs = await _ctlRangeReqCount(_mediaPath(_faststart));
          expect(reqs, 0, reason: 'play off local file issued $reqs requests');
        },
      );
    });

    // NOTE: V1.7 (cold seek) is intentionally omitted here — the same
    // seek-to-uncached-offset-during-stream behaviour flagged for Capacitor
    // needs a dedicated repro before it becomes a cross-binding assertion.
    // HLS/DASH (V3/V4) + `format` hint ops are deferred to the package
    // republish that ships format-hint plumbing (same as RN/Capacitor).
  });
}
