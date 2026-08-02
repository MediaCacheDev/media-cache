/// The cookie store the cache's own HTTP client uses, reachable from Dart.
///
/// Every other SDK gets session sharing for nothing. React Native's `fetch`
/// *is* OkHttp on Android and `URLSession` on iOS, and Capacitor bridges the
/// WebView's cookies into the same places, so a login performed anywhere in
/// those apps is already presented on cache requests.
///
/// Flutter is the exception. `dart:io`'s `HttpClient` keeps cookies inside the
/// Dart VM — there is no jar shared with OkHttp, `URLSession` or the WebView —
/// so an app that logs in through `package:http`, `dio` or `HttpClient`
/// directly leaves this store empty, and every cache request goes out
/// unauthenticated. This class is the seam: hand over what the app was given,
/// and the native client presents it from then on.
///
/// Most apps never touch it: `MediaCache.create` performs this exchange around
/// every `dart:io` request by itself, through the `MediaCacheHttpOverrides` it
/// installs (see `http_overrides.dart`, and `CacheConfig.shareDartCookies` to
/// turn it off). What follows is the manual equivalent, for a cache that opted
/// out or a login you would rather hand over yourself:
///
/// ```dart
/// final response = await client.post(loginUri, body: credentials);
/// await cache.cookies.storeFromHeaders(loginUri, response.headers['set-cookie']);
/// ```
///
/// Availability: Android and iOS only, and only while the cache takes part in
/// the app's cookie store. On desktop the cache speaks to the network through
/// curl, which has no shared store to reach, and on a cache configured with
/// `cookies: false` these calls are refused rather than quietly ignored —
/// silently doing nothing here would look exactly like a server that rejects
/// your session. Check [available] first if the caller cannot assume.
abstract class MediaCacheCookies {
  /// Whether this cache can share cookies at all — see the class docs.
  bool get available;

  /// The `Cookie` header value the cache would present to [url] right now,
  /// or `null` when it holds nothing for it.
  ///
  /// Useful in the other direction to the rest of this class: an app that
  /// wants its own client to inherit a session the cache established.
  Future<String?> load(Uri url);

  /// Stores the cookies in [setCookieHeaders] — raw `Set-Cookie` values, one
  /// per header line — against [url].
  ///
  /// Values that don't parse, or that are scoped to a domain [url] is not in,
  /// are dropped the same way the native client would drop them.
  Future<void> store(Uri url, List<String> setCookieHeaders);

  /// [store], for the shape response headers usually arrive in: a single
  /// string (one header), a list (several), or null (none, so nothing to do).
  ///
  /// `package:http` folds repeated headers into one comma-joined string, which
  /// cannot be split safely — an `Expires` date contains a comma — so a
  /// response carrying several cookies is better read from
  /// `response.headersSplitValues` or `HttpClientResponse.cookies`.
  Future<void> storeFromHeaders(Uri url, Object? setCookieHeader) {
    if (setCookieHeader == null) return Future<void>.value();
    if (setCookieHeader is String) return store(url, [setCookieHeader]);
    if (setCookieHeader is Iterable) {
      return store(url, setCookieHeader.map((v) => v.toString()).toList());
    }
    return Future<void>.value();
  }
}

/// Thrown when cookie sharing is asked for where it cannot be provided.
class CookieSharingUnavailableError extends UnsupportedError {
  CookieSharingUnavailableError(String message) : super(message);
}
