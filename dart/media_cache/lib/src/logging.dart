import 'dart:developer' as developer;

import 'log_vocabulary.dart';

/// Where MediaCache's diagnostics go. See docs/logging-and-error-handling-design.md.
///
/// A library does not own the host's output, so nothing is written anywhere the
/// app has not asked for. Install one of these and every record - from the Dart
/// SDK *and* from the C++ core underneath it - arrives in one stream as
/// structured fields rather than a formatted sentence.
///
/// ```dart
/// CacheConfig(
///   logLevel: LogLevel.debug,
///   logger: (level, event, context) =>
///       myStructuredLogger.log(level.name, event, context),
/// );
/// ```
///
/// [level] is already filtered against the configured level, so there is no
/// need to check it again. [event] is a stable, low-cardinality name from
/// [LogEvents] such as `download.failed` - safe to group and alert on.
/// [context] holds structured fields keyed by [LogFields] names; URLs are
/// already redacted unless the cache was configured otherwise.
///
/// Unlike the Kotlin and Swift sinks, this one is always called on the isolate
/// that owns the cache - records forwarded from native threads are hopped onto
/// the event loop first - so it needs no thread-safety of its own. It should
/// still return promptly: a slow sink delays the isolate, not just the log.
typedef MediaCacheLogger = void Function(
  LogLevel level,
  String event,
  Map<String, Object?> context,
);

/// Ready-made [MediaCacheLogger] sinks.
class MediaCacheLoggers {
  MediaCacheLoggers._();

  /// Writes to `dart:developer`, which surfaces in the Flutter/Dart DevTools
  /// logging view and in `flutter run` output.
  ///
  /// This is the default when a [LogLevel] is set but no sink is, so that "turn
  /// logging up and look" needs no code. `dart:developer` rather than `print`
  /// because `print` is rate-limited on Android and carries no level.
  static MediaCacheLogger developer({String name = 'MediaCache'}) =>
      (level, event, context) {
        final error = context[LogFields.error];
        final rest = error == null
            ? context
            : (Map<String, Object?>.of(context)..remove(LogFields.error));
        _developerLog(
          rest.isEmpty ? event : '$event $rest',
          name: name,
          level: _developerLevel(level),
          error: error,
        );
      };

  /// Discards everything. The default when no [LogLevel] is configured.
  static void none(LogLevel level, String event, Map<String, Object?> context) {}
}

// `dart:developer` levels follow package:logging's scale, not ours.
int _developerLevel(LogLevel level) => switch (level) {
      LogLevel.trace => 300,
      LogLevel.debug => 500,
      LogLevel.info => 800,
      LogLevel.warn => 900,
      LogLevel.error => 1000,
      LogLevel.silent => 2000,
    };

void _developerLog(
  String message, {
  required String name,
  required int level,
  Object? error,
}) =>
    developer.log(message, name: name, level: level, error: error);

/// The SDK's own view of a logger: a level check that costs an int comparison,
/// and lazily-built context so that a record nobody will see costs nothing to
/// *not* build.
///
/// Every internal call site goes through this rather than touching a
/// [MediaCacheLogger] directly, which is what makes the gating uniform and the
/// redaction unavoidable.
class Log {
  const Log(
    this._sink,
    this._threshold, {
    Map<String, Object?> bound = const {},
    bool redactUrls = true,
  })  : _bound = bound,
        _redactUrls = redactUrls;

  final MediaCacheLogger _sink;
  final LogLevel _threshold;
  final Map<String, Object?> _bound;

  /// Per-instance rather than global: two caches may disagree about it.
  final bool _redactUrls;

  /// For code paths that run before or without a configured cache.
  static const Log silent = Log(MediaCacheLoggers.none, LogLevel.silent);

  /// Builds the pair of loggers a cache needs: [Log] for the Dart SDK's own
  /// records, and the level/sink the native half should be configured with.
  ///
  /// A null [logger] means the same thing here as on every other platform: the
  /// Dart half writes to `dart:developer` and the native half writes to its own
  /// platform log, so nothing crosses a bridge that nobody is listening to.
  factory Log.forConfig({
    required LogLevel level,
    MediaCacheLogger? logger,
    bool redactUrls = true,
  }) =>
      Log(
        logger ?? MediaCacheLoggers.developer(),
        level,
        redactUrls: redactUrls,
      );

  /// A logger that adds [fields] to every record - a session id, a cache key.
  Log withFields(Map<String, Object?> fields) => Log(
        _sink,
        _threshold,
        bound: _bound.isEmpty ? fields : {..._bound, ...fields},
        redactUrls: _redactUrls,
      );

  bool isEnabled(LogLevel level) => level.value >= _threshold.value;

  void trace(String event, [Map<String, Object?> Function()? context]) =>
      _emit(LogLevel.trace, event, context);

  void debug(String event, [Map<String, Object?> Function()? context]) =>
      _emit(LogLevel.debug, event, context);

  void info(String event, [Map<String, Object?> Function()? context]) =>
      _emit(LogLevel.info, event, context);

  void warn(String event, [Map<String, Object?> Function()? context]) =>
      _emit(LogLevel.warn, event, context);

  void error(String event, [Map<String, Object?> Function()? context]) =>
      _emit(LogLevel.error, event, context);

  void _emit(
    LogLevel level,
    String event,
    Map<String, Object?> Function()? context,
  ) {
    if (!isEnabled(level)) return;
    deliver(level, event, context == null ? const {} : context());
  }

  /// Hands a record to the sink. Also the entry point for records forwarded
  /// from native, which arrive already levelled and already redacted by the
  /// core - running them through the same door keeps bound fields and
  /// sink-failure handling identical whichever half produced them.
  void deliver(LogLevel level, String event, Map<String, Object?> context) {
    final merged = _bound.isEmpty ? context : {..._bound, ...context};
    try {
      _sink(level, event, _redactUrls ? redactContext(merged) : merged);
    } catch (e, stack) {
      // A throwing sink must not take down the caller. There is nowhere to
      // report this to except the one destination that cannot itself be the
      // broken sink.
      _developerLog(
        'logger threw while handling $event',
        name: 'MediaCache',
        level: 900,
        error: e,
      );
      developer.log('', name: 'MediaCache', stackTrace: stack);
    }
  }
}

/// Strips credentials from URL-shaped fields before they reach a sink.
///
/// The C++ core redacts its own records; this covers the ones the Dart SDK
/// emits, so the rule holds wherever a record came from. Applied centrally for
/// the same reason it is in the core: a new call site cannot forget, and a
/// third-party sink cannot bypass it.
Map<String, Object?> redactContext(Map<String, Object?> context) {
  if (context.isEmpty) return context;
  Map<String, Object?>? copy;
  for (final entry in context.entries) {
    final value = entry.value;
    if (value is! String || !_needsRedaction(entry.key, value)) continue;
    final redacted = redactUrl(value);
    if (redacted != value) {
      (copy ??= Map<String, Object?>.of(context))[entry.key] = redacted;
    }
  }
  return copy ?? context;
}

bool _isUrlField(String key) =>
    key.length >= 3 && key.toLowerCase().endsWith('url');

/// Two rules, because a signature does not only travel in fields called "url".
/// The default cache key *is* the request URL, so a name-based rule alone leaks
/// the signature in `cacheKey` on the first signed request; any value shaped
/// like an absolute URL is treated as one. An app-authored key such as
/// `video?id=7` has no scheme and is left alone.
bool _needsRedaction(String key, String value) {
  if (!value.contains('?') && !value.contains('@')) return false;
  return _isUrlField(key) || value.contains('://');
}

/// Keeps scheme, host and path; drops the query string and any userinfo.
/// `https://cdn.x/a.mp4?X-Amz-Signature=…` becomes `https://cdn.x/a.mp4?…`.
String redactUrl(String raw) {
  var url = raw;
  final schemeEnd = url.indexOf('://');
  if (schemeEnd >= 0) {
    final authorityStart = schemeEnd + 3;
    final slash = url.indexOf('/', authorityStart);
    final authorityEnd = slash == -1 ? url.length : slash;
    final at = url.lastIndexOf('@', authorityEnd - 1);
    if (at >= authorityStart) {
      url = url.substring(0, authorityStart) + url.substring(at + 1);
    }
  }
  final query = url.indexOf('?');
  return query == -1 ? url : '${url.substring(0, query)}?…';
}
