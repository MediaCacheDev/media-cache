import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/cookies.dart';
import 'package:media_cache/src/http_overrides_io.dart';

/// Stands in for the native cookie store, which lives on the other side of a
/// platform channel and so cannot be reached from a unit test.
class _FakeCookies extends MediaCacheCookies {
  _FakeCookies({this.available = true});

  @override
  bool available;

  /// What [load] answers with, whatever the URL.
  String? held;

  /// How long a store takes to land. Non-zero in the ordering test, which is
  /// the whole reason the bridge interposes on `close()` rather than firing
  /// the hand-off and forgetting about it.
  Duration storeDelay = Duration.zero;

  final loads = <Uri>[];
  final stores = <MapEntry<Uri, List<String>>>[];

  @override
  Future<String?> load(Uri url) async {
    loads.add(url);
    return held;
  }

  @override
  Future<void> store(Uri url, List<String> setCookieHeaders) async {
    if (storeDelay > Duration.zero) await Future<void>.delayed(storeDelay);
    stores.add(MapEntry(url, setCookieHeaders));
  }
}

void main() {
  late HttpServer server;
  late Uri base;
  late List<String?> cookieHeadersSeen;

  setUp(() async {
    cookieHeadersSeen = [];
    server = await HttpServer.bind(InternetAddress.loopbackIPv4, 0);
    base = Uri.parse('http://${server.address.host}:${server.port}');
    server.listen((request) async {
      cookieHeadersSeen.add(request.headers.value(HttpHeaders.cookieHeader));
      switch (request.uri.path) {
        case '/login':
          request.response.headers.add(
            HttpHeaders.setCookieHeader,
            'sid=abc123; Path=/',
          );
          request.response.headers.add(
            HttpHeaders.setCookieHeader,
            'theme=dark; Path=/',
          );
          break;
        case '/plain':
          break;
      }
      request.response.write('ok');
      await request.response.close();
    });
  });

  tearDown(() async => server.close(force: true));

  Future<HttpClientResponse> fetch(
    HttpClient client,
    String path, {
    void Function(HttpClientRequest)? before,
  }) async {
    final request = await client.getUrl(base.replace(path: path));
    before?.call(request);
    final response = await request.close();
    await response.drain<void>();
    return response;
  }

  HttpClient clientFor(
    MediaCacheCookies cookies, {
    bool Function(Uri)? shouldSync,
  }) => MediaCacheHttpOverrides(
    cookies,
    shouldSync: shouldSync,
  ).createHttpClient(null);

  test('a Set-Cookie the app receives is handed to the cache', () async {
    final cookies = _FakeCookies();
    await fetch(clientFor(cookies), '/login');

    expect(cookies.stores, hasLength(1));
    expect(cookies.stores.single.key.path, '/login');
    expect(cookies.stores.single.value, [
      'sid=abc123; Path=/',
      'theme=dark; Path=/',
    ]);
  });

  test('every Set-Cookie line is passed through unparsed', () async {
    // Re-serialising a parsed cookie is where attributes get dropped or
    // reformatted; the native store should see exactly what the origin sent.
    final cookies = _FakeCookies();
    await fetch(clientFor(cookies), '/login');
    expect(cookies.stores.single.value.first, 'sid=abc123; Path=/');
  });

  test('close() does not complete until the cookies have landed', () async {
    final cookies = _FakeCookies()
      ..storeDelay = const Duration(milliseconds: 80);
    final client = clientFor(cookies);

    final request = await client.getUrl(base.replace(path: '/login'));
    final response = await request.close();
    // The point of the whole design: an app may issue a cache get on the very
    // next line, and the session has to be in place by then.
    expect(cookies.stores, hasLength(1));
    await response.drain<void>();
  });

  test('what the cache holds is presented on the way out', () async {
    final cookies = _FakeCookies()..held = 'sid=abc123';
    await fetch(clientFor(cookies), '/plain');

    expect(cookies.loads.single.path, '/plain');
    expect(cookieHeadersSeen.single, 'sid=abc123');
  });

  test('a Cookie header the caller set is left alone', () async {
    final cookies = _FakeCookies()..held = 'sid=from-store';
    await fetch(
      clientFor(cookies),
      '/plain',
      before: (r) => r.headers.set(HttpHeaders.cookieHeader, 'sid=mine'),
    );

    expect(cookieHeadersSeen.single, 'sid=mine');
  });

  test('a cookie the caller added to request.cookies is left alone', () async {
    final cookies = _FakeCookies()..held = 'sid=from-store';
    await fetch(
      clientFor(cookies),
      '/plain',
      before: (r) => r.cookies.add(Cookie('sid', 'mine')),
    );

    expect(cookieHeadersSeen.single, contains('sid=mine'));
    expect(cookieHeadersSeen.single, isNot(contains('from-store')));
  });

  test('nothing is sent when the store is empty', () async {
    final cookies = _FakeCookies();
    await fetch(clientFor(cookies), '/plain');
    expect(cookieHeadersSeen.single, isNull);
  });

  test('a response with no Set-Cookie stores nothing', () async {
    final cookies = _FakeCookies();
    await fetch(clientFor(cookies), '/plain');
    expect(cookies.stores, isEmpty);
  });

  test('shouldSync scopes the exchange to the origins it names', () async {
    final cookies = _FakeCookies()..held = 'sid=abc123';
    final client = clientFor(cookies, shouldSync: (u) => u.path == '/login');

    await fetch(client, '/plain');
    expect(cookies.loads, isEmpty);
    expect(cookieHeadersSeen.single, isNull);

    await fetch(client, '/login');
    expect(cookies.loads, hasLength(1));
    expect(cookies.stores, hasLength(1));
  });

  test('an unavailable store leaves the client untouched', () async {
    // Desktop, or a cache created with cookies:false. A global override is no
    // place to start failing an app's unrelated HTTP.
    final cookies = _FakeCookies(available: false)..held = 'sid=abc123';
    await fetch(clientFor(cookies), '/login');

    expect(cookies.loads, isEmpty);
    expect(cookies.stores, isEmpty);
    expect(cookieHeadersSeen.single, isNull);
  });

  test('a store that throws does not fail the app request', () async {
    final cookies = _ThrowingCookies();
    final response = await fetch(clientFor(cookies), '/login');
    expect(response.statusCode, 200);
  });

  test('install composes with an override that was already there', () async {
    final previous = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = previous);

    final inner = _CountingOverrides();
    HttpOverrides.global = inner;
    MediaCacheHttpOverrides.install(_FakeCookies());

    HttpClient().close();
    expect(
      inner.created,
      1,
      reason: 'the previous override should still be building the client',
    );
  });

  test('installing twice for one cache does not stack a second bridge', () {
    // MediaCache.create installs on every create; an app that also calls
    // install() by hand should not end up paying for the round trip twice.
    final previous = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = previous);

    final cookies = _FakeCookies();
    MediaCacheHttpOverrides.install(cookies);
    final installed = HttpOverrides.current;
    MediaCacheHttpOverrides.install(cookies);

    expect(identical(HttpOverrides.current, installed), isTrue);
  });

  test('uninstall puts back whatever was there before', () {
    final previous = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = previous);

    final inner = _CountingOverrides();
    HttpOverrides.global = inner;
    final cookies = _FakeCookies();
    MediaCacheHttpOverrides.install(cookies);
    MediaCacheHttpOverrides.uninstall(cookies);

    expect(identical(HttpOverrides.current, inner), isTrue);
  });

  test('disposing one cache leaves another cache bridging', () async {
    // Two caches, two bridges, and the app's own override under both. Taking
    // the middle one out has to rebuild the chain rather than truncate it.
    final previous = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = previous);

    final inner = _CountingOverrides();
    HttpOverrides.global = inner;
    final gone = _FakeCookies()..held = 'sid=gone';
    final staying = _FakeCookies()..held = 'sid=staying';
    MediaCacheHttpOverrides.install(gone);
    MediaCacheHttpOverrides.install(staying);
    MediaCacheHttpOverrides.uninstall(gone);

    final client = HttpClient();
    addTearDown(() => client.close());
    await fetch(client, '/plain');

    expect(cookieHeadersSeen.single, 'sid=staying');
    expect(gone.loads, isEmpty);
    expect(inner.created, 1);
  });

  test('uninstalling a bridge that was never installed changes nothing', () {
    final previous = HttpOverrides.current;
    addTearDown(() => HttpOverrides.global = previous);

    final inner = _CountingOverrides();
    HttpOverrides.global = inner;
    MediaCacheHttpOverrides.uninstall(_FakeCookies());

    expect(identical(HttpOverrides.current, inner), isTrue);
  });
}

class _ThrowingCookies extends MediaCacheCookies {
  @override
  bool get available => true;

  @override
  Future<String?> load(Uri url) async => throw StateError('no');

  @override
  Future<void> store(Uri url, List<String> setCookieHeaders) async =>
      throw StateError('no');
}

class _CountingOverrides extends HttpOverrides {
  int created = 0;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    created++;
    return super.createHttpClient(context);
  }
}
