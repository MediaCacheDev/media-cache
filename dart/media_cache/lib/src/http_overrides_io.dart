import 'dart:convert' show Encoding;
import 'dart:io';

import 'cookies.dart';

/// Keeps Dart's HTTP client and the cache's in one session, automatically.
///
/// [MediaCache.create] installs this for you — `CacheConfig.shareDartCookies`
/// is on by default — so an app that just logs in and calls `get()` needs
/// nothing from this class. Reach for it directly only to scope the exchange
/// or to run it on a cache created with `shareDartCookies: false`:
///
/// ```dart
/// final cache = await MediaCache.create(
///   config: CacheConfig(basePath: dir, shareDartCookies: false),
/// );
/// MediaCacheHttpOverrides.install(
///   cache.cookies,
///   shouldSync: (url) => url.host == 'api.example.com',
/// );
/// ```
///
/// Once installed, every `dart:io` request — which includes `package:http`'s
/// `IOClient` and dio's default adapter — presents the cookies the cache holds
/// for that URL, and every response's `Set-Cookie` is handed back to the cache.
/// A login through the app's own client is therefore recognised by cache
/// requests, and vice versa, which is what React Native and Capacitor apps get
/// from their frameworks for nothing.
///
/// The exchange is synchronous with the request: [HttpClientRequest.close]
/// does not complete until the response's cookies have reached the native
/// store, so `await login(); await cache.get(...)` is safe with no delay in
/// between.
///
/// Three things it does not do, all deliberate:
///
/// * It leaves alone any request that already carries a `Cookie` header or
///   entries in [HttpClientRequest.cookies] — an app that names its own
///   session has said what it wants.
/// * It cannot see a `Set-Cookie` issued on a redirect hop that `dart:io`
///   followed internally, because only the final response's headers survive.
///   Log in with `followRedirects: false` and drive the hops yourself if your
///   origin sets the session on a 302.
/// * Where cookie sharing is unavailable — desktop, or a cache created with
///   `cookies: false` — it passes requests straight through rather than
///   throwing, since a global override is no place to fail an app's unrelated
///   HTTP.
class MediaCacheHttpOverrides extends HttpOverrides {
  MediaCacheHttpOverrides(
    this._cookies, {
    HttpOverrides? previous,
    bool Function(Uri url)? shouldSync,
  })  : _previous = previous,
        _shouldSync = shouldSync;

  /// Installs this as the global override, preserving whatever was already
  /// there so the two compose rather than one replacing the other.
  ///
  /// Installing a second time for the same [cookies] does nothing: two caches
  /// each want their own bridge, but one cache wants one, however many times
  /// the app — or [MediaCache.create], which calls this itself — asks.
  static void install(
    MediaCacheCookies cookies, {
    bool Function(Uri url)? shouldSync,
  }) {
    final current = HttpOverrides.current;
    if (_isInstalledFor(current, cookies)) return;
    HttpOverrides.global = MediaCacheHttpOverrides(
      cookies,
      previous: current,
      shouldSync: shouldSync,
    );
  }

  /// Takes one cache's bridge back out — what [MediaCache.dispose] does for a
  /// bridge it installed.
  ///
  /// The rest of the chain is rebuilt around the gap rather than discarded, so
  /// another cache's bridge, and whatever override the app had before any of
  /// them, keep working.
  static void uninstall(MediaCacheCookies cookies) {
    final current = HttpOverrides.current;
    final remaining = _without(current, cookies);
    if (!identical(remaining, current)) HttpOverrides.global = remaining;
  }

  static bool _isInstalledFor(
      HttpOverrides? overrides, MediaCacheCookies cookies) {
    for (var node = overrides;
        node is MediaCacheHttpOverrides;
        node = node._previous) {
      if (identical(node._cookies, cookies)) return true;
    }
    return false;
  }

  static HttpOverrides? _without(
      HttpOverrides? overrides, MediaCacheCookies cookies) {
    if (overrides is! MediaCacheHttpOverrides) return overrides;
    final rest = _without(overrides._previous, cookies);
    if (identical(overrides._cookies, cookies)) return rest;
    if (identical(rest, overrides._previous)) return overrides;
    return MediaCacheHttpOverrides(
      overrides._cookies,
      previous: rest,
      shouldSync: overrides._shouldSync,
    );
  }

  final MediaCacheCookies _cookies;
  final HttpOverrides? _previous;
  final bool Function(Uri url)? _shouldSync;

  @override
  HttpClient createHttpClient(SecurityContext? context) {
    final inner = _previous?.createHttpClient(context) ??
        super.createHttpClient(context);
    if (!_cookies.available) return inner;
    return _SyncingHttpClient(inner, _cookies, _shouldSync);
  }

  @override
  String findProxyFromEnvironment(Uri url, Map<String, String>? environment) {
    return _previous?.findProxyFromEnvironment(url, environment) ??
        super.findProxyFromEnvironment(url, environment);
  }
}

/// Delegates everything to [_inner], and interposes on the two moments that
/// matter: the cookies going out, and the ones coming back.
class _SyncingHttpClient implements HttpClient {
  _SyncingHttpClient(this._inner, this._cookies, this._shouldSync);

  final HttpClient _inner;
  final MediaCacheCookies _cookies;
  final bool Function(Uri url)? _shouldSync;

  Future<HttpClientRequest> _wrap(Future<HttpClientRequest> pending) async {
    final request = await pending;
    final url = request.uri;
    final scope = _shouldSync;
    if (scope != null && !scope(url)) return request;

    // A caller who has already named their own cookies has made the decision.
    // They usually cannot have done so yet — the request is handed to them
    // after this returns — which is why `_SyncingRequest` checks again at
    // close() for the ones that arrive in between.
    String? injected;
    final alreadyNamed = request.cookies.isNotEmpty ||
        request.headers[HttpHeaders.cookieHeader] != null;
    if (!alreadyNamed) {
      final header = await _swallow(() => _cookies.load(url));
      if (header != null && header.isNotEmpty) {
        request.headers.set(HttpHeaders.cookieHeader, header);
        injected = header;
      }
    }
    return _SyncingRequest(request, url, _cookies, injected: injected);
  }

  /// Cookie sharing is a convenience layered under someone else's request; it
  /// must never be the reason that request fails.
  static Future<T?> _swallow<T>(Future<T> Function() body) async {
    try {
      return await body();
    } catch (_) {
      return null;
    }
  }

  @override
  Future<HttpClientRequest> open(
          String method, String host, int port, String path) =>
      _wrap(_inner.open(method, host, port, path));

  @override
  Future<HttpClientRequest> openUrl(String method, Uri url) =>
      _wrap(_inner.openUrl(method, url));

  @override
  Future<HttpClientRequest> get(String host, int port, String path) =>
      _wrap(_inner.get(host, port, path));

  @override
  Future<HttpClientRequest> getUrl(Uri url) => _wrap(_inner.getUrl(url));

  @override
  Future<HttpClientRequest> post(String host, int port, String path) =>
      _wrap(_inner.post(host, port, path));

  @override
  Future<HttpClientRequest> postUrl(Uri url) => _wrap(_inner.postUrl(url));

  @override
  Future<HttpClientRequest> put(String host, int port, String path) =>
      _wrap(_inner.put(host, port, path));

  @override
  Future<HttpClientRequest> putUrl(Uri url) => _wrap(_inner.putUrl(url));

  @override
  Future<HttpClientRequest> delete(String host, int port, String path) =>
      _wrap(_inner.delete(host, port, path));

  @override
  Future<HttpClientRequest> deleteUrl(Uri url) => _wrap(_inner.deleteUrl(url));

  @override
  Future<HttpClientRequest> patch(String host, int port, String path) =>
      _wrap(_inner.patch(host, port, path));

  @override
  Future<HttpClientRequest> patchUrl(Uri url) => _wrap(_inner.patchUrl(url));

  @override
  Future<HttpClientRequest> head(String host, int port, String path) =>
      _wrap(_inner.head(host, port, path));

  @override
  Future<HttpClientRequest> headUrl(Uri url) => _wrap(_inner.headUrl(url));

  @override
  Duration get idleTimeout => _inner.idleTimeout;
  @override
  set idleTimeout(Duration value) => _inner.idleTimeout = value;

  @override
  Duration? get connectionTimeout => _inner.connectionTimeout;
  @override
  set connectionTimeout(Duration? value) => _inner.connectionTimeout = value;

  @override
  int? get maxConnectionsPerHost => _inner.maxConnectionsPerHost;
  @override
  set maxConnectionsPerHost(int? value) => _inner.maxConnectionsPerHost = value;

  @override
  bool get autoUncompress => _inner.autoUncompress;
  @override
  set autoUncompress(bool value) => _inner.autoUncompress = value;

  @override
  String? get userAgent => _inner.userAgent;
  @override
  set userAgent(String? value) => _inner.userAgent = value;

  @override
  set authenticate(
          Future<bool> Function(Uri url, String scheme, String? realm)? f) =>
      _inner.authenticate = f;

  @override
  void addCredentials(Uri url, String realm, HttpClientCredentials creds) =>
      _inner.addCredentials(url, realm, creds);

  @override
  set authenticateProxy(
          Future<bool> Function(
                  String host, int port, String scheme, String? realm)?
              f) =>
      _inner.authenticateProxy = f;

  @override
  void addProxyCredentials(
          String host, int port, String realm, HttpClientCredentials creds) =>
      _inner.addProxyCredentials(host, port, realm, creds);

  @override
  set connectionFactory(
          Future<ConnectionTask<Socket>> Function(
                  Uri url, String? proxyHost, int? proxyPort)?
              f) =>
      _inner.connectionFactory = f;

  @override
  set findProxy(String Function(Uri url)? f) => _inner.findProxy = f;

  @override
  set keyLog(Function(String line)? callback) => _inner.keyLog = callback;

  @override
  set badCertificateCallback(
          bool Function(X509Certificate cert, String host, int port)?
              callback) =>
      _inner.badCertificateCallback = callback;

  @override
  void close({bool force = false}) => _inner.close(force: force);
}

/// Delegates to [_inner] and holds [close] open until the response's cookies
/// have been handed to the cache — the property that makes "log in, then get"
/// work with nothing in between.
class _SyncingRequest implements HttpClientRequest {
  _SyncingRequest(this._inner, this._url, this._cookies, {String? injected})
      : _injected = injected;

  final HttpClientRequest _inner;
  final Uri _url;
  final MediaCacheCookies _cookies;

  /// The `Cookie` header this bridge put on the request, if any. Kept so it
  /// can be taken back off again — see [_yieldToCallerCookies].
  final String? _injected;
  bool _harvested = false;

  /// `dart:io` *appends* `request.cookies` to whatever `Cookie` header is
  /// already set rather than replacing it, so a caller who filled that list
  /// after the request was handed to them would put two conflicting values on
  /// the wire. Theirs is the deliberate one.
  ///
  /// Only reachable while the headers are still unsent, which covers every
  /// request without a body. Once a body has been written the headers are
  /// already gone and there is nothing to undo — a caller who both writes a
  /// body and uses `request.cookies` should set the header directly instead.
  void _yieldToCallerCookies() {
    if (_injected == null || _inner.cookies.isEmpty) return;
    try {
      _inner.headers.removeAll(HttpHeaders.cookieHeader);
    } catch (_) {}
  }

  Future<HttpClientResponse> _harvest(HttpClientResponse response) async {
    if (_harvested) return response;
    _harvested = true;
    // Raw header lines rather than `response.cookies`: re-serialising a parsed
    // Cookie can lose or reformat attributes, and the native store is perfectly
    // able to parse what the origin actually sent.
    final lines = response.headers[HttpHeaders.setCookieHeader];
    if (lines == null || lines.isEmpty) return response;
    try {
      await _cookies.store(_url, lines);
    } catch (_) {
      // Same reasoning as the load side: the app's request already succeeded,
      // and failing it now over a cookie would be a worse outcome than the
      // 401 the next cache request may take.
    }
    return response;
  }

  @override
  Future<HttpClientResponse> close() async {
    _yieldToCallerCookies();
    return _harvest(await _inner.close());
  }

  @override
  Future<HttpClientResponse> get done => _inner.done.then(_harvest);

  @override
  bool get bufferOutput => _inner.bufferOutput;
  @override
  set bufferOutput(bool value) => _inner.bufferOutput = value;

  @override
  int get contentLength => _inner.contentLength;
  @override
  set contentLength(int value) => _inner.contentLength = value;

  @override
  Encoding get encoding => _inner.encoding;
  @override
  set encoding(Encoding value) => _inner.encoding = value;

  @override
  bool get followRedirects => _inner.followRedirects;
  @override
  set followRedirects(bool value) => _inner.followRedirects = value;

  @override
  int get maxRedirects => _inner.maxRedirects;
  @override
  set maxRedirects(int value) => _inner.maxRedirects = value;

  @override
  bool get persistentConnection => _inner.persistentConnection;
  @override
  set persistentConnection(bool value) => _inner.persistentConnection = value;

  @override
  List<Cookie> get cookies => _inner.cookies;

  @override
  HttpHeaders get headers => _inner.headers;

  @override
  String get method => _inner.method;

  @override
  Uri get uri => _inner.uri;

  @override
  HttpConnectionInfo? get connectionInfo => _inner.connectionInfo;

  @override
  void abort([Object? exception, StackTrace? stackTrace]) =>
      _inner.abort(exception, stackTrace);

  @override
  void add(List<int> data) => _inner.add(data);

  @override
  void addError(Object error, [StackTrace? stackTrace]) =>
      _inner.addError(error, stackTrace);

  @override
  Future<void> addStream(Stream<List<int>> stream) => _inner.addStream(stream);

  @override
  Future<void> flush() => _inner.flush();

  @override
  void write(Object? object) => _inner.write(object);

  @override
  void writeAll(Iterable<dynamic> objects, [String separator = '']) =>
      _inner.writeAll(objects, separator);

  @override
  void writeCharCode(int charCode) => _inner.writeCharCode(charCode);

  @override
  void writeln([Object? object = '']) => _inner.writeln(object);
}