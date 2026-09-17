import 'cookies.dart';

const String _kUnsupported =
    'MediaCacheHttpOverrides needs dart:io, which Flutter Web does not have. '
    'Cookies in a web build are the browser\'s to manage, and fetch already '
    'sends them for you.';

/// Web placeholder - see the `dart:io` implementation for what this does.
class MediaCacheHttpOverrides {
  MediaCacheHttpOverrides(
    MediaCacheCookies cookies, {
    Object? previous,
    bool Function(Uri url)? shouldSync,
  }) {
    throw UnsupportedError(_kUnsupported);
  }

  static void install(
    MediaCacheCookies cookies, {
    bool Function(Uri url)? shouldSync,
  }) {
    throw UnsupportedError(_kUnsupported);
  }

  /// Nothing to take out - install never succeeded here. A no-op rather than a
  /// throw so teardown paths that run on every platform can call it blindly.
  static void uninstall(MediaCacheCookies cookies) {}
}
