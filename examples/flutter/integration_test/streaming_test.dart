/// Streaming integration tests for media_cache: `prefetchStream` and
/// `StreamingSession`, without a player.
///
/// Mirrors the RN (`examples/rn`) and Capacitor (`examples/ionic`) V5 prefetch
/// ops and their shared-reader case. Playback through a player is tested in the
/// media_cache_video_player repo, which owns the Flutter video player.
///
/// Real media is served by the Node test-server's /media/* route
/// (scripts/generate_test_media.sh).
///
/// Run with:
///   flutter test integration_test/streaming_test.dart
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

// Android emulator reaches the host loopback via 10.0.2.2; iOS simulator uses
// localhost. Matches `_testServerBase` in media_cache_test.dart.
final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

const _long = 'testvideo-long.mp4';
const _longDurationSec = 30;

// Byte counts are read from the fixture manifest at run time, never written
// down here. `scripts/generate_test_media.sh` re-encodes the fixtures with
// whatever ffmpeg the machine has, and two ffmpeg builds do not agree on the
// byte count for identical input.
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

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late MediaCache cache;
  late String basePath;

  setUpAll(() async {
    await _loadFixtureManifest();
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_streaming_test';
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
    await cache.dispose();
  });

  group('Streaming', () {
    // ── V5 prefetch / fetch-ahead (mirror RN Detox V5.1/V5.2/V5.3) ───────────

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

    // A player disposed mid-load closes its member store while a fetch is
    // still running on a native thread. That fetch must finish on a live
    // store rather than crash the app (media_cache_video_player#1).
    testWidgets('closing a VideoMemberStore while a fetch runs lets the fetch finish',
        (tester) async {
      await cache.clear();
      const segment = 'hls/v240_000.ts';
      final store = await cache.createVideoMemberStore(
        config: const VideoMemberStoreConfig(strategy: CacheStrategy.networkOnly),
      );
      await store.note(_mediaUrl('hls/master.m3u8'), isManifest: true);
      // 25 KB/s, so the fetch is still running when the store closes.
      final url = _mediaUrl(segment, 200);
      final fetch = store.fetchThrough(url);
      await Future<void>.delayed(const Duration(milliseconds: 500));
      await store.close();

      final bytes = await fetch;
      expect(bytes.length, _bytesOf(segment));
      expect(() => store.read(url), throwsStateError);

      // The cache is unaffected: a new store on it works.
      final next = await cache.createVideoMemberStore();
      await next.note(_mediaUrl('hls/master.m3u8'), isManifest: true);
      expect(await next.parentCacheKey(), isNotEmpty);
      await next.close();
    });
  });
}
