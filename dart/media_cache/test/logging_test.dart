import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/log_vocabulary.dart';
import 'package:media_cache/src/logging.dart';

/// Captures what a host's sink would have seen.
class _Recorder {
  final records =
      <({LogLevel level, String event, Map<String, Object?> context})>[];

  MediaCacheLogger get sink =>
      (level, event, context) =>
          records.add((level: level, event: event, context: context));
}

void main() {
  group('level gating', () {
    test('drops everything below the configured level', () {
      final recorder = _Recorder();
      final log = Log(recorder.sink, LogLevel.warn);

      log.trace('a');
      log.debug('b');
      log.info('c');
      log.warn('d');
      log.error('e');

      expect(recorder.records.map((r) => r.event), ['d', 'e']);
    });

    test('does not build context for a level nobody is listening to', () {
      final recorder = _Recorder();
      final log = Log(recorder.sink, LogLevel.error);
      var built = 0;

      log.debug('skipped', () {
        built++;
        return const {};
      });
      log.error('emitted', () {
        built++;
        return const {};
      });

      expect(built, 1);
    });

    test('silent emits nothing at all', () {
      final recorder = _Recorder();
      final log = Log(recorder.sink, LogLevel.silent);
      log.error('nope');
      expect(recorder.records, isEmpty);
    });

    test('Log.silent tolerates every call', () {
      expect(() => Log.silent.error('x', () => {'a': 1}), returnsNormally);
    });
  });

  group('bound fields', () {
    test('withFields adds to every record and call-site fields win', () {
      final recorder = _Recorder();
      final log = Log(
        recorder.sink,
        LogLevel.debug,
      ).withFields({LogFields.cacheId: 'c1', LogFields.cacheKey: 'bound'});

      log.debug('e1');
      log.debug('e2', () => {LogFields.cacheKey: 'per-call'});

      expect(recorder.records[0].context[LogFields.cacheId], 'c1');
      expect(recorder.records[0].context[LogFields.cacheKey], 'bound');
      expect(recorder.records[1].context[LogFields.cacheKey], 'per-call');
    });
  });

  group('redaction', () {
    test('strips the query string from a signed URL', () {
      final recorder = _Recorder();
      Log(recorder.sink, LogLevel.debug).debug(
        'e',
        () => {
          LogFields.url:
              'https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef',
        },
      );

      expect(
        recorder.records.single.context[LogFields.url],
        'https://cdn.example.com/a.mp4?…',
      );
    });

    test('strips userinfo credentials', () {
      final recorder = _Recorder();
      Log(recorder.sink, LogLevel.debug).debug(
        'e',
        () => {LogFields.url: 'https://user:secret@cdn.example.com/a.mp4'},
      );

      expect(
        recorder.records.single.context[LogFields.url],
        'https://cdn.example.com/a.mp4',
      );
    });

    test('redacts by value, not just by field name', () {
      // The default cache key *is* the request URL, so a name-based rule alone
      // leaks the signature the first time anyone caches a signed URL.
      final recorder = _Recorder();
      Log(recorder.sink, LogLevel.debug).debug(
        'e',
        () => {
          LogFields.cacheKey:
              'https://cdn.example.com/a.mp4?X-Amz-Signature=deadbeef',
        },
      );

      expect(
        recorder.records.single.context[LogFields.cacheKey],
        'https://cdn.example.com/a.mp4?…',
      );
    });

    test('leaves an app-authored key alone', () {
      final recorder = _Recorder();
      Log(
        recorder.sink,
        LogLevel.debug,
      ).debug('e', () => {LogFields.cacheKey: 'video?id=7'});

      expect(recorder.records.single.context[LogFields.cacheKey], 'video?id=7');
    });

    test('is idempotent, so a record forwarded from native is unchanged', () {
      final recorder = _Recorder();
      Log(
        recorder.sink,
        LogLevel.debug,
      ).debug('e', () => {LogFields.url: 'https://cdn.example.com/a.mp4?…'});

      expect(
        recorder.records.single.context[LogFields.url],
        'https://cdn.example.com/a.mp4?…',
      );
    });

    test('can be turned off for local debugging', () {
      final recorder = _Recorder();
      Log(recorder.sink, LogLevel.debug, redactUrls: false).debug(
        'e',
        () => {LogFields.url: 'https://cdn.example.com/a.mp4?sig=abc'},
      );

      expect(
        recorder.records.single.context[LogFields.url],
        'https://cdn.example.com/a.mp4?sig=abc',
      );
    });
  });

  group('sink failures', () {
    test('a throwing sink does not take down the caller', () {
      final log = Log(
        (_, _, _) => throw StateError('bad sink'),
        LogLevel.debug,
      );
      expect(() => log.error('boom'), returnsNormally);
    });
  });

  group('forConfig', () {
    test('defaults to a sink rather than silence when a level is set', () {
      // A host that sets only a level should see records without writing an
      // adapter first.
      expect(
        Log.forConfig(level: LogLevel.debug).isEnabled(LogLevel.debug),
        isTrue,
      );
    });

    test('honours the configured threshold', () {
      final log = Log.forConfig(level: LogLevel.error);
      expect(log.isEnabled(LogLevel.warn), isFalse);
      expect(log.isEnabled(LogLevel.error), isTrue);
    });
  });
}
