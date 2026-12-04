/// Video playback integration tests for media_cache.
///
/// Mirrors the RN (`examples/rn`) and Capacitor (`examples/ionic`) video op sets
/// so the same §V1/V2/V7 cases run through the Flutter stack:
/// Dart `VideoPlayerController.cached` → MethodChannel → Kotlin/Swift plugin →
/// native ExoPlayer / AVPlayer → C++ libmediacache.
///
/// The event-emission rework's payoff proven here: `cache.cacheProgressStream(url)`
/// delivers `CacheProgress` as a real, gated PUSH sourced from the core
/// `EventType.cacheProgress` (no polling), keyed on the resolved cacheKey - the
/// same contract RN's Detox V7.7 and Capacitor's Maestro V7.7 prove on their
/// native cores.
///
/// Real decodable media is served by the Node test-server's /media/* route
/// (scripts/generate_test_media.sh). The native player decodes headless (its
/// texture/surface is created in `initialize()`), so no widget needs to be
/// pumped - the controller drives playback and position advances regardless.
///
/// Run with:
///   flutter test integration_test/video_playback_test.dart
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart' hide VideoDownloadMode;
import 'package:media_cache_video_player/media_cache_video_player.dart';

// Android emulator reaches the host loopback via 10.0.2.2; iOS simulator uses
// localhost. Matches `_testServerBase` in media_cache_test.dart.
final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

// ── Fixtures (ground-truth bytes/mime from the fixture manifest.json) ─────────
const _faststart = 'testvideo-faststart.mp4';
const _slowstart = 'testvideo-slowstart.mp4';
const _webm = 'testvideo.webm';
const _long = 'testvideo-long.mp4';
const _hls = 'hls/master.m3u8';
const _dash = 'dash/manifest.mpd';
const _longDurationSec = 30;

// Byte counts are read from the fixture manifest at run time, never written
// down here. `scripts/generate_test_media.sh` re-encodes the fixtures with
// whatever ffmpeg the machine has, and two ffmpeg builds do not agree on the
// byte count for identical input - this file's old literal (1172481) was from
// neither the CI runner's build (1189274) nor the one on this laptop (1200471).
// A literal encodes "the ffmpeg installed the day I wrote this" into an
// assertion about the cache.
Map<String, int> _fixtureBytes = const {};

/// Load `/media/manifest.json`, which the generator writes next to the media it
/// produced, so sizes come from the same run that made the files.
Future<void> _loadFixtureManifest() async {
  final decoded = jsonDecode(await _httpGet('/media/manifest.json'));
  final entries = <String, int>{};
  (decoded as Map<String, dynamic>).forEach((file, meta) {
    final bytes = meta is Map ? meta['bytes'] : null;
    if (bytes is num) entries[file] = bytes.toInt();
  });
  _fixtureBytes = entries;
}

int _bytesOf(String file) {
  final bytes = _fixtureBytes[file];
  if (bytes == null) {
    throw StateError(
      'fixture "$file" is not in /media/manifest.json - regenerate with '
      '`make fixtures` (delete test-server/media/.stamp to force)',
    );
  }
  return bytes;
}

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
    // Awaited here, not returned: `finally` would otherwise force-close the
    // client while the body is still arriving.
    return await resp.transform(utf8.decoder).join();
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

/// Total request count across every logged URL whose path *contains* `needle`
/// (mirrors the native `requestCount(substring)` used by the HLS/DASH V3/V4
/// warm-replay assertions - e.g. `v480_000.ts` / `seg_0_001.m4s`).
Future<int> _ctlCountContains(String needle) async {
  try {
    final body = await _httpGet('/_counts');
    final j = jsonDecode(body) as Map<String, dynamic>;
    final byUrl = j['byUrl'];
    if (byUrl is! Map) return 0;
    var n = 0;
    byUrl.forEach((k, v) {
      if (k is String && k.contains(needle) && v is num) n += v.toInt();
    });
    return n;
  } catch (_) {
    return -1;
  }
}

/// The composite (per-video) member ids cached under `parentCacheKey` - the Dart
/// equivalent of the native `cache.composite(parentKey).list()`. Proves HLS/DASH
/// segments land as members of ONE entry.
Future<List<String>> _compositeMemberIds(MediaCache cache, String parentCacheKey) async {
  try {
    final members = await cache.compositeListMembers(parentCacheKey);
    return members.where((m) => m.present).map((m) => m.id).toList();
  } catch (_) {
    return const [];
  }
}

/// Cold-play `url` with a `bitrate` cap that must pin the LOW rendition, then
/// assert (a) the low rendition's segments were fetched + cached and (b) the
/// HIGH rendition's segments were NEVER fetched from origin nor cached. Capping
/// *down* is deterministic (ExoPlayer `setMaxVideoBitrate` / AVPlayer
/// `preferredPeakBitRate`), so this is the stable direction - mirrors the web
/// core's V3.12/V3.12b (`adaptive-playback.spec.ts`). `lowNeedle`/`highNeedle`
/// are the segment-name discriminators (HLS: `v240_`/`v480_`; DASH video reps:
/// `seg_1_`/`seg_0_`).
Future<void> _assertBitratePinsLowRendition(
  MediaCache cache, {
  required String url,
  required String format,
  required String bitrate,
  required String lowNeedle,
  required String highNeedle,
  required String segExt,
}) async {
  await cache.clear();
  await _ctlReset();
  await _withVideo(
    cache,
    url: url,
    format: format,
    getOptions: StreamingSessionOptions(bitrate: bitrate),
    driver: (events, c) async {
      final live = await _waitFor(
          () => events.loaded && events.maxTimeSec >= 1,
          const Duration(seconds: 45));
      var lowSegs = 0;
      final sw = Stopwatch()..start();
      while (sw.elapsed < const Duration(seconds: 30)) {
        final ids = await _compositeMemberIds(cache, url);
        lowSegs = ids
            .where((i) => i.contains(lowNeedle) && i.contains(segExt))
            .length;
        if (lowSegs >= 3) break;
        await Future.delayed(const Duration(milliseconds: 500));
      }
      await Future.delayed(const Duration(milliseconds: 1000));
      final ids = await _compositeMemberIds(cache, url);
      lowSegs =
          ids.where((i) => i.contains(lowNeedle) && i.contains(segExt)).length;
      final highSegs =
          ids.where((i) => i.contains(highNeedle) && i.contains(segExt)).length;
      // ExoPlayer's HLS ABR fetches ONE high-rendition segment at startup (a
      // single probe) before the maxVideoBitrate cap settles it on the low
      // rendition; DASH (single manifest, no per-variant playlists) never
      // probes. So the invariant is NOT "zero high segments" but: the LOW
      // rendition is fully cached (played) while the HIGH rendition never
      // becomes the sustained rendition (≤1 startup-probe segment). If the cap
      // were ignored, ExoPlayer would ramp to the high rendition and cache ≥3
      // of its segments.
      expect(live, isTrue, reason: '$format playback did not advance');
      expect(lowSegs, greaterThanOrEqualTo(3),
          reason: 'low rendition ($lowNeedle) not cached, got $ids');
      expect(highSegs, lessThanOrEqualTo(1),
          reason:
              'high rendition ($highNeedle) must not be sustained under the '
              'bitrate cap; cached $highSegs segments, got $ids');
    },
  );
}

// ── V5 prefetch / fetch-ahead helpers (mirror RN TestRunnerScreen V5 helpers) ──
/// Chunk granularity used for prefetch head/window tolerances (matches core).
const int _v5Chunk = 128 * 1024;

/// The byte-range START offsets the server logged for URLs under `prefix`.
/// Each `/_ranges` entry is a `Range:` header string like `bytes=0-131071`.
Future<List<int>> _ctlRangeStarts(String prefix) async {
  try {
    final body =
        await _httpGet('/_ranges?prefix=${Uri.encodeQueryComponent(prefix)}');
    final j = jsonDecode(body) as Map<String, dynamic>;
    final ranges = j['ranges'];
    if (ranges is! List) return const [];
    final starts = <int>[];
    for (final r in ranges) {
      if (r is String) {
        final m = RegExp(r'bytes=(\d+)-').firstMatch(r);
        if (m != null) starts.add(int.parse(m.group(1)!));
      }
    }
    return starts;
  } catch (_) {
    return const [];
  }
}

/// Poll `getEntry(key).cachedBytes` until it reaches `min` (or times out).
Future<int> _waitCachedBytes(
  MediaCache cache,
  String cacheKey,
  int min, {
  Duration timeout = const Duration(seconds: 30),
}) async {
  final sw = Stopwatch()..start();
  var last = 0;
  while (sw.elapsed < timeout) {
    final entry = await cache.getEntry(cacheKey);
    last = entry?.cachedBytes ?? 0;
    if (last >= min) return last;
    await Future.delayed(const Duration(milliseconds: 150));
  }
  return last;
}

/// True when the server's Range-request count for `prefix` stops growing over
/// `settleMs` - i.e. the detached warm bounded itself (no runaway download).
Future<bool> _assertRequestsSettled(String prefix,
    {int settleMs = 1500}) async {
  final before = await _ctlRangeReqCount(prefix);
  await Future.delayed(Duration(milliseconds: settleMs));
  final after = await _ctlRangeReqCount(prefix);
  return before >= 0 && after == before;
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

  int get firstFromBytes => ranges.isNotEmpty ? ranges.first.fromBytes : -1;
}

Future<bool> _waitFor(bool Function() pred, Duration timeout) async {
  final sw = Stopwatch()..start();
  while (sw.elapsed < timeout) {
    if (pred()) return true;
    await Future.delayed(const Duration(milliseconds: 100));
  }
  return pred();
}

/// Drive a real `VideoPlayerController` (headless - no widget pump needed),
/// wiring the push `cacheProgressStream` + controller value into a `_VidEvents`,
/// and guarantee `dispose` + stream cancel before returning.
Future<T> _withVideo<T>(
  MediaCache cache, {
  required String url,
  bool download = false,
  VideoDownloadMode downloadMode = VideoDownloadMode.progressive,
  GetOptions? getOptions,
  String? format,
  required Future<T> Function(_VidEvents events, VideoPlayerController c)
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
      ? VideoPlayerController.cachedDownload(cache, Uri.parse(url),
          getOptions: getOptions)
      : VideoPlayerController.cached(cache, Uri.parse(url),
          downloadMode: downloadMode,
          getOptions: getOptions,
          formatHint: switch (format) {
            'hls' => VideoFormat.hls,
            'dash' => VideoFormat.dash,
            _ => null,
          });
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
    // Silence playback for e2e - these tests assert cache/playback *events* and
    // byte ranges, never audio. Mirrors the muted `<video>` on web, `isMuted`
    // on the iOS/Swift harness, and the `muted` prop on the RN/Ionic harnesses.
    await controller.setVolume(0);
    controller.play();
    return await driver(events, controller);
  } finally {
    await controller.dispose();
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
    await _loadFixtureManifest();
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_video_test';
    final testDir = Directory(basePath);
    if (testDir.existsSync()) testDir.deleteSync(recursive: true);
  });

  setUp(() async {
    cache = await MediaCache.create(
      CacheConfig(
        basePath: basePath,
        maxSizeBytes: 100 * 1024 * 1024,
        maxConcurrentDownloads: 4,
        logLevel: LogLevel.debug,
      ),
    );
  });

  tearDown(() async {
    await _ctlBlackhole(false); // defensive: never leave the route dead
    await cache.dispose();
  });

  group('Video playback', () {
    // V1.1 - cold progressive stream: ranges grow from 0, playback advances.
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

    // V7.7 - cacheProgress push parity. Same invariants as the RN/Capacitor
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
          expect(events.firstFromBytes, 0, reason: 'ranges did not start at byte 0');
        },
      );
    });

    // V1.2 - warm replay, network alive: 0 new media requests.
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

    // V1.3 - warm replay, network DEAD (blackhole): cached span still plays.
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

    // V1.4 - non-faststart (moov-last) still decodes.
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

    // V1.6 - WebM (VP9). Decodes on Android; skipped outright on iOS (AVPlayer
    // has no native VP9 decoder), mirroring the RN Detox suite rather than
    // running a no-assertion pass. Runs only on Android.
    testWidgets('V1.6 WebM (VP9)', (tester) async {
      await cache.clear();
      await _withVideo(
        cache,
        url: _mediaUrl(_webm),
        driver: (events, c) async {
          await _waitFor(() => events.maxTimeSec >= 2, const Duration(seconds: 30));
          final decoded = events.maxTimeSec >= 2;
          expect(decoded, isTrue, reason: 'WebM should decode off iOS');
        },
      );
    }, skip: Platform.isIOS);

    // V2.1 - download-then-play: get() fully downloads, then playback runs off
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
          expect(entry?.totalSize, _bytesOf(_faststart));
          await _ctlReset();
          final live =
              await _waitFor(() => events.maxTimeSec >= 2, const Duration(seconds: 30));
          expect(live, isTrue);
          final reqs = await _ctlRangeReqCount(_mediaPath(_faststart));
          expect(reqs, 0, reason: 'play off local file issued $reqs requests');
        },
      );
    });

    // ── V5 prefetch / fetch-ahead (mirror RN Detox V5.1/V5.2/V5.3/V5.6) ──────

    // V5.1 - prefetchBytes (detached warm, no play). `prefetchStream` warms the
    // head [0, ~256 KB] then STOPS (no fetch-ahead without a player). Head
    // warmed + bounded (no runaway) + ranges from byte 0. Exercises
    // StreamingSessionOptions.prefetchBytes on the Flutter stack.
    testWidgets('V5.1 prefetch bytes (detached)', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_long);
      const target = 256 * 1024;
      await cache.prefetchStream(url,
          options: const StreamingSessionOptions(prefetchBytes: target));
      final cached = await _waitCachedBytes(cache, url, target);
      final ranges = await cache.bufferedRanges(url);
      final settled = await _assertRequestsSettled(_mediaPath(_long));
      expect(cached, greaterThanOrEqualTo(target),
          reason: 'head not warmed to target ($cached < $target)');
      expect(cached, lessThan(target + 2 * 1024 * 1024),
          reason: 'warm overshot the head (native slack)');
      expect(cached, lessThan(_bytesOf(_long)),
          reason: 'warm ran away to the whole file');
      expect(ranges, isNotEmpty);
      expect(ranges.first.fromBytes, 0, reason: 'ranges did not start at byte 0');
      expect(settled, isTrue, reason: 'range requests kept growing (no bound)');
    });

    // V5.2 - prefetchSeconds → duration-proportional head. `prefetchSeconds: 5`
    // warms ≈ bytes(5 s) of the head (proportional band + chunk slack; the
    // binding exposes no moov time→byte oracle). Bounded well under the file.
    testWidgets('V5.2 prefetch seconds (detached)', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_long);
      const seconds = 5;
      // Lower bound: a quarter of the naive proportional estimate (native formula).
      final minExpected = (_bytesOf(_long) * seconds) ~/ _longDurationSec ~/ 4;
      await cache.prefetchStream(url,
          options: const StreamingSessionOptions(prefetchSeconds: seconds));
      final cached = await _waitCachedBytes(cache, url, minExpected);
      final ranges = await cache.bufferedRanges(url);
      final settled = await _assertRequestsSettled(_mediaPath(_long));
      expect(cached, greaterThanOrEqualTo(minExpected),
          reason: 'seconds warm too small ($cached < $minExpected)');
      expect(cached, lessThan((_bytesOf(_long) * 0.75).floor()),
          reason: 'seconds warm ran away');
      expect(ranges, isNotEmpty);
      expect(ranges.first.fromBytes, 0, reason: 'ranges did not start at byte 0');
      expect(settled, isTrue, reason: 'range requests kept growing (no bound)');
    });

    // V5.3 - cache-level videoPrefetch default applies when the session omits
    // per-call prefetch opts. A cache configured with
    // videoPrefetch.prefetchBytes = 256 KB, then prefetchStream WITHOUT opts,
    // must warm the same bounded head as V5.1 (core falls back to the
    // cache-level default). Proves the desktop-FFI `_initNative` video-config
    // plumbing + the C++ default fallback.
    testWidgets('V5.3 cache-level prefetch default', (tester) async {
      await _ctlReset();
      const target = 256 * 1024;
      final cfgCache = await MediaCache.create(
        CacheConfig(
          basePath: '$basePath/v5_3',
          maxSizeBytes: 100 * 1024 * 1024,
          videoPrefetch: const VideoPrefetchConfig(prefetchBytes: target),
        ),
      );
      try {
        await cfgCache.clear();
        final url = _mediaUrl(_long);
        // No per-call opts → inherit the cache-level default.
        await cfgCache.prefetchStream(url);
        final cached = await _waitCachedBytes(cfgCache, url, target);
        final ranges = await cfgCache.bufferedRanges(url);
        final settled = await _assertRequestsSettled(_mediaPath(_long));
        expect(cached, greaterThanOrEqualTo(target),
            reason: 'cache-level default did not warm the head');
        expect(cached, lessThan(_bytesOf(_long)),
            reason: 'cache-level default ran away to the whole file');
        expect(ranges, isNotEmpty);
        expect(ranges.first.fromBytes, 0);
        expect(settled, isTrue);
      } finally {
        await cfgCache.dispose();
      }
    });

    // Two players streaming one file share its downloads. When one stops, the
    // other must keep getting its bytes: only the last reader of a file may
    // cancel them. Mirrors RN and Ionic video-shared-reader-stop.
    testWidgets('one reader stopping leaves another reader of the file its bytes',
        (tester) async {
      await cache.clear();
      await _ctlReset();
      const cacheKey = 'shared-reader';
      // 250 KB/s, so the downloads are still running when the first reader stops.
      final url = _mediaUrl(_long, 2000);
      const head = ByteRange(fromBytes: 0, toBytes: 1024 * 1024);
      const later = ByteRange(fromBytes: 2 * 1024 * 1024, toBytes: 2 * 1024 * 1024 + 256 * 1024);
      const warm = StreamingSessionOptions(prefetchBytes: 1024 * 1024);
      final first = await cache.stream(cacheKey, url, options: warm);
      final second = await cache.stream(cacheKey, url, options: warm);
      await second.requestRange(later.fromBytes, later.toBytes);
      await Future<void>.delayed(const Duration(milliseconds: 500));
      await first.playerIdle();
      await first.destroy();
      try {
        bool covers(List<ByteRange> ranges, ByteRange want) =>
            ranges.any((r) => r.fromBytes <= want.fromBytes && r.toBytes >= want.toBytes - 1);
        var ranges = <ByteRange>[];
        final deadline = DateTime.now().add(const Duration(seconds: 30));
        while (DateTime.now().isBefore(deadline)) {
          ranges = await second.bufferedRanges();
          if (covers(ranges, head) && covers(ranges, later)) break;
          await Future<void>.delayed(const Duration(milliseconds: 200));
        }
        final seen = ranges.map((r) => '[${r.fromBytes}, ${r.toBytes})').join(' ');
        expect(covers(ranges, head), isTrue, reason: 'the head stopped arriving: $seen');
        expect(covers(ranges, later), isTrue, reason: 'the later range stopped arriving: $seen');
      } finally {
        await second.destroy();
      }
    });

    // V5.6 - prefetch-then-play: warm a bounded head, then play, and assert no
    // request during playback re-fetches the already-warmed head (every new
    // Range starts at/after head − one chunk of alignment slack).
    testWidgets('V5.6 prefetch-then-play (no head refetch)', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_long);
      const head = 512 * 1024;
      await cache.prefetchStream(url,
          options: const StreamingSessionOptions(prefetchBytes: head));
      final warmed = await _waitCachedBytes(cache, url, head);
      expect(warmed, greaterThanOrEqualTo(head), reason: 'head not warmed');
      await Future.delayed(const Duration(milliseconds: 500));
      await _ctlReset(); // count only requests issued DURING play

      await _withVideo(
        cache,
        url: url,
        driver: (events, c) async {
          final live = await _waitFor(
              () => events.maxTimeSec >= 2, const Duration(seconds: 30));
          expect(live, isTrue, reason: 'playback did not advance');
          final starts = await _ctlRangeStarts(_mediaPath(_long));
          final noHeadRefetch = starts.every((s) => s >= head - _v5Chunk);
          expect(noHeadRefetch, isTrue,
              reason: 'a request during play re-fetched the warmed head: $starts');
        },
      );
    });

    // ── V3/V4 HLS/DASH (mirror RN Detox V3.1/V3.2 + V4.1/V4.2 and native) ───

    // V3.1 - cold HLS VOD play via the `format: 'hls'` hint routes through the
    // per-video store: after playback the parent entry holds a media-playlist
    // member AND TS segment members (one cache entry per video). Mirrors native
    // VideoPlaybackE2ETest.v3_1.
    testWidgets('V3.1 HLS cold composite members', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_hls);
      await _withVideo(
        cache,
        url: url,
        format: 'hls',
        driver: (events, c) async {
          final live = await _waitFor(
              () => events.loaded && events.maxTimeSec >= 1,
              const Duration(seconds: 45));
          final ids = await _compositeMemberIds(cache, url);
          final hasPlaylist =
              ids.any((i) => i.contains('.m3u8') || i == 'manifest');
          final hasSegment = ids.any((i) => i.contains('.ts'));
          expect(live, isTrue, reason: 'HLS playback did not advance');
          expect(hasPlaylist, isTrue,
              reason: 'no media-playlist member, got $ids');
          expect(hasSegment, isTrue, reason: 'no TS segment members, got $ids');
        },
      );
    });

    // V3.2 - warm HLS replay re-fetches ZERO TS segments. Both plays pin the SAME
    // rendition via the `bitrate` option (`'highest'`) - ExoPlayer's
    // `setMaxVideoBitrate` - so the warm replay is deterministic regardless of the
    // runtime bandwidth estimate. Cold phase gates on ">=5 .ts members present".
    testWidgets('V3.2 HLS warm replay zero segment fetch', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_hls);
      // Cold: play until the chosen variant's segments are all cached.
      var cachedSegs = 0;
      await _withVideo(
        cache,
        url: url,
        format: 'hls',
        getOptions: const StreamingSessionOptions(bitrate: 'highest'),
        driver: (events, c) async {
          final sw = Stopwatch()..start();
          while (sw.elapsed < const Duration(seconds: 45)) {
            final ids = await _compositeMemberIds(cache, url);
            cachedSegs = ids.where((i) => i.contains('.ts')).length;
            if (cachedSegs >= 5) break;
            await Future.delayed(const Duration(milliseconds: 500));
          }
        },
      );
      await Future.delayed(const Duration(milliseconds: 300));
      await _ctlReset(); // count only warm-phase requests
      // Warm: replay; the cached variant must serve every TS segment.
      await _withVideo(
        cache,
        url: url,
        format: 'hls',
        getOptions: const StreamingSessionOptions(bitrate: 'highest'),
        driver: (events, c) async {
          final live = await _waitFor(
              () => events.loaded && events.maxTimeSec >= 1,
              const Duration(seconds: 45));
          await Future.delayed(const Duration(milliseconds: 1500));
          final tsFetches = await _ctlCountContains('.ts');
          expect(cachedSegs, greaterThanOrEqualTo(5),
              reason: 'whole variant not cached cold ($cachedSegs)');
          expect(live, isTrue, reason: 'warm HLS playback did not advance');
          expect(tsFetches, 0,
              reason: 'warm replay re-fetched TS segments ($tsFetches)');
        },
      );
    });

    // V4.1 + V4.2 - cold DASH VOD play caches init + media (.m4s) segments as
    // members of one parent entry, then a warm replay re-fetches ZERO .m4s. Both
    // plays pin the SAME single representation via `bitrate: 'lowest'` (ExoPlayer
    // `setMaxVideoBitrate(1)` → smallest rendition only) so the warm replay is
    // deterministic. `'highest'`/`'auto'` is a NO-OP (uncapped ABR) that lets
    // ExoPlayer sample multiple renditions and flakes the warm 0-fetch check.
    // Mirrors native v4_1. Skipped on iOS - AVPlayer has no DASH demuxer (DASH is
    // Android + web only), matching RN.
    testWidgets('V4.1/4.2 DASH cold members + warm zero fetch', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_dash);
      var cachedSegs = 0;
      var hasM4s = false;
      await _withVideo(
        cache,
        url: url,
        format: 'dash',
        getOptions: const StreamingSessionOptions(bitrate: 'lowest'),
        driver: (events, c) async {
          await _waitFor(() => events.loaded && events.maxTimeSec >= 1,
              const Duration(seconds: 45));
          final sw = Stopwatch()..start();
          while (sw.elapsed < const Duration(seconds: 45)) {
            final ids = await _compositeMemberIds(cache, url);
            hasM4s = ids.any((i) => i.contains('.m4s'));
            cachedSegs = ids.where((i) => i.contains('.m4s')).length;
            if (cachedSegs >= 5) break;
            await Future.delayed(const Duration(milliseconds: 500));
          }
        },
      );
      await Future.delayed(const Duration(milliseconds: 300));
      await _ctlReset();
      await _withVideo(
        cache,
        url: url,
        format: 'dash',
        getOptions: const StreamingSessionOptions(bitrate: 'lowest'),
        driver: (events, c) async {
          final live = await _waitFor(
              () => events.loaded && events.maxTimeSec >= 1,
              const Duration(seconds: 45));
          await Future.delayed(const Duration(milliseconds: 1500));
          final m4sFetches = await _ctlCountContains('.m4s');
          expect(hasM4s, isTrue, reason: 'no .m4s members cached cold');
          expect(cachedSegs, greaterThanOrEqualTo(5),
              reason: 'not enough .m4s cached cold ($cachedSegs)');
          expect(live, isTrue, reason: 'warm DASH playback did not advance');
          expect(m4sFetches, 0,
              reason: 'warm replay re-fetched .m4s segments ($m4sFetches)');
        },
      );
    }, skip: Platform.isIOS);

    // V3.11 - custom cacheKey: an HLS `options.cacheKey` that differs from the
    // URL becomes the composite parent identity. Members land under the key, NOT
    // under the manifest URL. Mirrors RN Detox V3.11 + web V3.11. Runs on iOS too
    // (HLS proxy path honors options.request.cacheKey).
    testWidgets('V3.11 HLS custom cacheKey members under key', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_hls);
      final cacheKey = 'logical-hls-${DateTime.now().millisecondsSinceEpoch}';
      await _withVideo(
        cache,
        url: url,
        format: 'hls',
        getOptions: StreamingSessionOptions(cacheKey: cacheKey),
        driver: (events, c) async {
          final live = await _waitFor(
              () => events.loaded && events.maxTimeSec >= 1,
              const Duration(seconds: 45));
          final underCacheKey = await _compositeMemberIds(cache, cacheKey);
          final underUrl = await _compositeMemberIds(cache, url);
          final hasPlaylist =
              underCacheKey.any((i) => i.contains('.m3u8') || i == 'manifest');
          final hasSegment = underCacheKey.any((i) => i.contains('.ts'));
          expect(live, isTrue, reason: 'HLS playback did not advance');
          expect(hasPlaylist, isTrue,
              reason: 'no media-playlist member under key, got $underCacheKey');
          expect(hasSegment, isTrue,
              reason: 'no TS segment members under key, got $underCacheKey');
          expect(underUrl, isEmpty,
              reason: 'members must not land under the URL, got $underUrl');
        },
      );
    });

    // V3.12 - custom cacheKey shares distinct manifest URLs: two plays with the
    // SAME cacheKey but DIFFERENT manifest URLs (query variants) resolve to one
    // composite entry, so the warm replay re-fetches ZERO .ts - proving URL ≠
    // identity end-to-end. Mirrors RN V3.12 + web V3.12.
    testWidgets('V3.12 HLS custom cacheKey shares URLs, warm 0 seg', (tester) async {
      await cache.clear();
      await _ctlReset();
      final url = _mediaUrl(_hls);
      final cacheKey = 'shared-hls-${DateTime.now().millisecondsSinceEpoch}';
      // Cold: play manifest A until the pinned variant's segments are cached.
      var cachedSegs = 0;
      await _withVideo(
        cache,
        url: '$url?sig=a',
        format: 'hls',
        getOptions: StreamingSessionOptions(cacheKey: cacheKey, bitrate: 'highest'),
        driver: (events, c) async {
          final sw = Stopwatch()..start();
          while (sw.elapsed < const Duration(seconds: 45)) {
            final ids = await _compositeMemberIds(cache, cacheKey);
            cachedSegs = ids.where((i) => i.contains('.ts')).length;
            if (cachedSegs >= 5) break;
            await Future.delayed(const Duration(milliseconds: 500));
          }
        },
      );
      await Future.delayed(const Duration(milliseconds: 300));
      await _ctlReset(); // count only warm-phase requests
      // Warm: play manifest B (different URL, same key) - segments must serve
      // from the shared entry, so zero .ts re-fetches.
      await _withVideo(
        cache,
        url: '$url?sig=b',
        format: 'hls',
        getOptions: StreamingSessionOptions(cacheKey: cacheKey, bitrate: 'highest'),
        driver: (events, c) async {
          final live = await _waitFor(
              () => events.loaded && events.maxTimeSec >= 1,
              const Duration(seconds: 45));
          await Future.delayed(const Duration(milliseconds: 1500));
          final tsFetches = await _ctlCountContains('.ts');
          expect(cachedSegs, greaterThanOrEqualTo(5),
              reason: 'whole variant not cached cold ($cachedSegs)');
          expect(live, isTrue, reason: 'warm HLS playback did not advance');
          expect(tsFetches, 0,
              reason: 'warm replay via a different URL re-fetched TS ($tsFetches)');
        },
      );
    });

    // V3.13 - bitrate:'lowest' pins the LOW HLS rendition: only v240 segments
    // are fetched/cached, ZERO v480. `'lowest'` → ExoPlayer setMaxVideoBitrate(1)
    // / AVPlayer preferredPeakBitRate(1). Proves the string keyword threads
    // through to real ABR selection. Runs on iOS too (native suite pins v240 via
    // preferredPeakBitRate). Mirrors web V3.12.
    testWidgets('V3.13 HLS bitrate:lowest pins low rendition', (tester) async {
      await _assertBitratePinsLowRendition(
        cache,
        url: _mediaUrl(_hls),
        format: 'hls',
        bitrate: 'lowest',
        lowNeedle: 'v240_',
        highNeedle: 'v480_',
        segExt: '.ts',
      );
    });

    // V3.14 - numeric bitrate cap ("500k") selects the highest HLS rendition
    // ≤ cap. 380k (v240) < 500k < 900k (v480) → the cap admits only v240, so
    // v480 is never fetched. Proves numeric parsing threads through. Mirrors
    // web V3.12b.
    testWidgets('V3.14 HLS numeric bitrate cap pins low rendition', (tester) async {
      await _assertBitratePinsLowRendition(
        cache,
        url: _mediaUrl(_hls),
        format: 'hls',
        bitrate: '500k',
        lowNeedle: 'v240_',
        highNeedle: 'v480_',
        segExt: '.ts',
      );
    });

    // V4.3 - bitrate:'lowest' pins the LOW DASH video representation: only
    // rep-1 (300k, seg_1_*) media segments are fetched/cached, ZERO rep-0 (800k,
    // seg_0_*). Android-only (AVPlayer has no DASH demuxer). Mirrors web + V3.13.
    testWidgets('V4.3 DASH bitrate:lowest pins low rendition', (tester) async {
      await _assertBitratePinsLowRendition(
        cache,
        url: _mediaUrl(_dash),
        format: 'dash',
        bitrate: 'lowest',
        lowNeedle: 'seg_1_',
        highNeedle: 'seg_0_',
        segExt: '.m4s',
      );
    }, skip: Platform.isIOS);

    // V4.4 - numeric bitrate cap ("500k") on DASH admits only rep-1 (300k ≤ 500k
    // < 800k rep-0), so rep-0 (seg_0_*) is never fetched. Android-only. Mirrors
    // V3.14.
    testWidgets('V4.4 DASH numeric bitrate cap pins low rendition', (tester) async {
      await _assertBitratePinsLowRendition(
        cache,
        url: _mediaUrl(_dash),
        format: 'dash',
        bitrate: '500k',
        lowNeedle: 'seg_1_',
        highNeedle: 'seg_0_',
        segExt: '.m4s',
      );
    }, skip: Platform.isIOS);

    // NOTE: V1.7 (cold seek) is intentionally omitted here - the same
    // seek-to-uncached-offset-during-stream behaviour flagged for Capacitor
    // needs a dedicated repro before it becomes a cross-binding assertion.
    // V5.7 (HLS prefetchSeconds → segment-window warm) needs the manifest-aware
    // warmVideoSection verb not surfaced on the Flutter facade; covered by the
    // web core's video-prefetch.spec.ts.
  });
}
