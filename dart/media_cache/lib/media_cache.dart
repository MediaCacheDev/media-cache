/// Universal media caching for Flutter, backed by the same C++ core the native
/// iOS, Android, React Native and Capacitor SDKs use.
///
/// One cache handles images, audio, arbitrary files, and video - including
/// cache-while-playing over HTTP range requests, so a stream fills the cache as
/// it plays rather than being downloaded twice.
///
/// Create a cache with the async [MediaCache.create] factory, then read through
/// it with `get`:
///
/// ```dart
/// final cache = await MediaCache.create(
///   CacheConfig(
///     location: CacheLocation.cache,   // or .files, to survive an OS reclaim
///     maxSizeBytes: 500 * 1024 * 1024,
///   ),
/// );
///
/// final media = await cache.get('https://cdn.example.com/image.jpg');
/// print(media?.src);       // local file path
/// print(media?.fromCache); // true on subsequent calls
/// ```
///
/// Use the async factory on Android and iOS. The synchronous `MediaCache(...)`
/// constructor is desktop-only (direct FFI) and throws on mobile; there,
/// `location` cannot be resolved and [CacheConfig.basePath] is required -
/// `path_provider` is the usual way to get one.
///
/// Supported on Android, iOS, macOS, Linux and Windows. Flutter Web is not
/// supported - the core is native code reached over FFI.
library media_cache;

export 'src/cookies.dart';
export 'src/http_overrides.dart';
export 'src/http_transport.dart';
export 'src/log_vocabulary.dart' show ErrorCodes, LogEvents, LogFields, LogLevel;
export 'src/logging.dart' show MediaCacheLogger, MediaCacheLoggers;
export 'src/media_cache.dart';
export 'src/types.dart'
    hide inMemoryBodyOf, rawSrcOf, resolvedGetOptions, storedBodyReaderOf;
