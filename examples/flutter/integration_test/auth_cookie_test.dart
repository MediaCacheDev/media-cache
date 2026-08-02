/// Cookie session sharing between Dart's HTTP client and the cache's.
///
/// Flutter is the one SDK where this does not happen by itself. React Native's
/// `fetch` is OkHttp on Android and `URLSession` on iOS — the very clients the
/// cache uses — and Capacitor bridges the WebView's cookies into both. Dart's
/// `HttpClient` keeps cookies inside the VM, so a Flutter app that logs in
/// through `package:http`, dio or `HttpClient` directly leaves the native jar
/// empty and every cache request unauthenticated.
///
/// The SDK closes that gap by itself — `MediaCache.create` installs the bridge
/// unless `shareDartCookies: false` says not to — so most of these tests opt
/// out first, in order to pin what each layer underneath does: the isolation an
/// opted-out cache still has, the explicit hand-off through `cache.cookies`,
/// and the automatic exchange `MediaCacheHttpOverrides` performs. One test
/// takes the default path and calls nothing at all.
///
/// Run with:
///   flutter test integration_test/auth_cookie_test.dart -d <device_id>
import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:integration_test/integration_test.dart';
import 'package:path_provider/path_provider.dart';
import 'package:media_cache/media_cache.dart';

final _testServerBase =
    Platform.isAndroid ? 'http://10.0.2.2:4567' : 'http://localhost:4567';

/// 8 KB, but only for a caller presenting a live session cookie.
Uri _protectedUrl() =>
    Uri.parse('$_testServerBase/auth/protected?t=${DateTime.now().microsecondsSinceEpoch}');

final _loginUrl = Uri.parse('$_testServerBase/auth/login');
final _resetUrl = Uri.parse('$_testServerBase/auth/reset');

void main() {
  IntegrationTestWidgetsFlutterBinding.ensureInitialized();

  late MediaCache cache;
  late String basePath;

  /// A client with no bridge attached — what an app has before it opts in.
  Future<Map<String, Object?>> plainLogin() async {
    final client = HttpClient();
    try {
      final request = await client.postUrl(_loginUrl);
      final response = await request.close();
      final body = await response.transform(utf8.decoder).join();
      return {
        'session': (jsonDecode(body) as Map)['session'] as String,
        'setCookie': response.headers[HttpHeaders.setCookieHeader] ?? <String>[],
      };
    } finally {
      client.close();
    }
  }

  /// Invalidates every session the server has issued, so a cookie left in the
  /// device's store by an earlier test cannot make a later one pass.
  Future<void> resetSessions() async {
    final client = HttpClient();
    try {
      final request = await client.postUrl(_resetUrl);
      await (await request.close()).drain<void>();
    } finally {
      client.close();
    }
  }

  setUpAll(() async {
    final dir = await getTemporaryDirectory();
    basePath = '${dir.path}/mediacache_auth_cookie_test';
    final testDir = Directory(basePath);
    if (testDir.existsSync()) testDir.deleteSync(recursive: true);
  });

  setUp(() async {
    await resetSessions();
    cache = await MediaCache.create(
      config: CacheConfig(
        basePath: basePath,
        maxSizeBytes: 20 * 1024 * 1024,
        logLevel: LogLevel.debug,
        // Opted out on purpose: the tests below drive each layer of the bridge
        // by hand, which they cannot do if creating the cache has already put
        // one in place. The default is exercised by its own test.
        shareDartCookies: false,
      ),
    );
    await cache.clear();
  });

  tearDown(() async {
    HttpOverrides.global = null;
    await cache.dispose();
  });

  group('Cookie sharing', () {
    testWidgets('a plain dart:io login is invisible to a cache that opted out',
        (tester) async {
      // The gap this whole feature exists to close, still there for anyone who
      // asked for it to be. Nothing is wrong with the login — the session is
      // real, it just lives somewhere the native client cannot see.
      await plainLogin();

      Object? failure;
      CachedMedia? media;
      try {
        media = await cache.get(_protectedUrl().toString());
      } catch (e) {
        failure = e;
      }

      expect(failure != null || media == null, isTrue,
          reason: 'a session held only in the Dart VM must not authorise the '
              'native client');
    });

    testWidgets('handing the cookies over explicitly authorises the cache',
        (tester) async {
      final login = await plainLogin();
      final setCookie = (login['setCookie']! as List).cast<String>();
      expect(setCookie, isNotEmpty);

      await cache.cookies.store(_loginUrl, setCookie);

      final media = await cache.get(_protectedUrl().toString());
      expect(media, isNotNull);
      expect(media!.sizeBytes, 8192);
      expect(media.fromCache, isFalse);
    });

    testWidgets('the bridge reads back what the native client would send',
        (tester) async {
      final login = await plainLogin();
      await cache.cookies
          .store(_loginUrl, (login['setCookie']! as List).cast<String>());

      final header = await cache.cookies.load(_loginUrl);
      expect(header, isNotNull);
      expect(header, contains('mcsession=${login['session']}'));
    });

    testWidgets('a default cache carries the session with no code at all',
        (tester) async {
      // The whole point: create the cache, log in with whatever HTTP client the
      // app already uses, and the media request behind that session works.
      // Nothing below touches cache.cookies or HttpOverrides.
      final before = HttpOverrides.current;
      final auto = await MediaCache.create(
        config: CacheConfig(
          basePath: '${basePath}_auto',
          maxSizeBytes: 5 * 1024 * 1024,
        ),
      );
      try {
        await plainLogin();

        final media = await auto.get(_protectedUrl().toString());
        expect(media, isNotNull);
        expect(media!.sizeBytes, 8192);
      } finally {
        await auto.dispose();
      }

      // And a disposed cache leaves the app's HTTP stack as it found it.
      expect(HttpOverrides.current, same(before));
    });

    testWidgets('HttpOverrides carries the session with no bookkeeping',
        (tester) async {
      // What the default does under the covers, on a cache that opted out.
      // The login below is an ordinary dart:io request.
      MediaCacheHttpOverrides.install(cache.cookies);

      await plainLogin();

      final media = await cache.get(_protectedUrl().toString());
      expect(media, isNotNull);
      expect(media!.sizeBytes, 8192);
    });

    testWidgets('a cache that opted out refuses the bridge rather than '
        'silently ignoring it', (tester) async {
      final opted = await MediaCache.create(
        config: CacheConfig(
          basePath: '${basePath}_off',
          maxSizeBytes: 5 * 1024 * 1024,
          cookies: false,
        ),
      );
      try {
        final login = await plainLogin();
        expect(
          () => opted.cookies
              .store(_loginUrl, (login['setCookie']! as List).cast<String>()),
          throwsA(isA<CookieSharingUnavailableError>()),
        );
        expect(opted.cookies.available, isFalse);
      } finally {
        await opted.dispose();
      }
    });

    testWidgets('a session established through the cache is readable by the app',
        (tester) async {
      // The reverse direction, which the overrides rely on: whatever the
      // native store holds is what Dart requests will present.
      final login = await plainLogin();
      await cache.cookies
          .store(_loginUrl, (login['setCookie']! as List).cast<String>());
      MediaCacheHttpOverrides.install(cache.cookies);

      final client = HttpClient();
      try {
        final request = await client.getUrl(Uri.parse('$_testServerBase/auth/whoami'));
        final response = await request.close();
        final body = jsonDecode(await response.transform(utf8.decoder).join());
        expect(body['session'], login['session']);
        expect(body['valid'], isTrue);
      } finally {
        client.close();
      }
    });
  });
}
