import 'dart:convert';

import 'package:flutter/services.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/src/log_vocabulary.dart';
import 'package:media_cache/src/logging.dart';
import 'package:media_cache/src/media_cache_channel.dart';
import 'package:media_cache/src/types.dart';

void main() {
  TestWidgetsFlutterBinding.ensureInitialized();

  late MediaCacheChannel cache;
  late List<MethodCall> log;
  dynamic nextResult;

  setUp(() {
    cache = MediaCacheChannel(Log.silent);
    log = [];
    nextResult = null;

    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('media_cache'), (
          MethodCall call,
        ) async {
          log.add(call);
          return nextResult;
        });
  });

  tearDown(() {
    TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
        .setMockMethodCallHandler(const MethodChannel('media_cache'), null);
  });

  CacheConfig defaultConfig({String basePath = '/tmp/mc'}) =>
      CacheConfig(basePath: basePath, maxSizeBytes: 100 * 1024 * 1024);

  Map<String, Object?> getReply(
    Map<String, Object?> result, {
    Uint8List? body,
  }) => {'json': jsonEncode(result), 'body': ?body};

  Future<void> initWithDefaults() async {
    nextResult = <String, dynamic>{'cachePtr': 42, 'connectivityPtr': 7};
    await cache.init(defaultConfig());
    log.clear();
    nextResult = null;
  }

  // ═══════════════════════════════════════════════════════════════
  // Lifecycle
  // ═══════════════════════════════════════════════════════════════

  group('Lifecycle', () {
    test('init sends correct config to native and stores cachePtr', () async {
      nextResult = <String, dynamic>{'cachePtr': 99, 'connectivityPtr': 5};
      await cache.init(defaultConfig(basePath: '/data/mc'));

      final createCall = log.firstWhere((c) => c.method == 'create');
      expect(createCall.arguments['basePath'], '/data/mc');
      expect(createCall.arguments['maxSizeBytes'], 100 * 1024 * 1024);
      expect(createCall.arguments['strategy'], 'cache-first');
      expect(cache.nativePointerAddress, 99);
      // init also auto-registers one `onEvent` listener per EventType so the
      // event pipeline is ready before the first `events()` call. We only
      // assert the create call shape above.
      final onEventCalls = log.where((c) => c.method == 'onEvent').toList();
      expect(onEventCalls, isNotEmpty);
    });

    test(
      'init sends location and name so native can resolve a directory',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 12, 'connectivityPtr': 0};
        await cache.init(
          const CacheConfig(location: CacheLocation.files, name: 'thumbs'),
        );

        final createCall = log.firstWhere((c) => c.method == 'create');
        // Null rather than absent, and the location carried as its wire string:
        // the plugin resolves `location` + `name` through the same platform SDK
        // React Native and Capacitor use, so all three land in one directory for
        // one name. A `basePath` here would win over both.
        expect(createCall.arguments['basePath'], isNull);
        expect(createCall.arguments['location'], 'files');
        expect(createCall.arguments['name'], 'thumbs');
      },
    );

    test('init sends maxInMemoryBodyBytes only when set', () async {
      nextResult = <String, dynamic>{'cachePtr': 15, 'connectivityPtr': 0};
      await cache.init(const CacheConfig(maxInMemoryBodyBytes: 4096));
      expect(
        log
            .firstWhere((c) => c.method == 'create')
            .arguments['maxInMemoryBodyBytes'],
        4096,
      );

      log.clear();
      cache = MediaCacheChannel(Log.silent);
      nextResult = <String, dynamic>{'cachePtr': 16, 'connectivityPtr': 0};
      await cache.init(const CacheConfig());
      expect(
        (log.firstWhere((c) => c.method == 'create').arguments as Map)
            .containsKey('maxInMemoryBodyBytes'),
        isFalse,
      );
    });

    test('init defaults to the reclaimable cache location', () async {
      nextResult = <String, dynamic>{'cachePtr': 13, 'connectivityPtr': 0};
      await cache.init(const CacheConfig());

      final createCall = log.firstWhere((c) => c.method == 'create');
      expect(createCall.arguments['location'], 'cache');
      expect(createCall.arguments['name'], 'mediacache');
    });

    test('an explicit basePath still crosses the channel untouched', () async {
      nextResult = <String, dynamic>{'cachePtr': 14, 'connectivityPtr': 0};
      await cache.init(
        const CacheConfig(
          basePath: '/data/somewhere/else',
          location: CacheLocation.documents,
        ),
      );

      final createCall = log.firstWhere((c) => c.method == 'create');
      // The native side applies the precedence - path beats name - so Dart
      // must send both rather than deciding here.
      expect(createCall.arguments['basePath'], '/data/somewhere/else');
      expect(createCall.arguments['location'], 'documents');
    });

    test(
      'init sends timeouts as the nested object the config parser reads',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 15, 'connectivityPtr': 0};
        await cache.init(
          const CacheConfig(
            basePath: '/tmp/mc',
            timeouts: TransportTimeouts(stallMs: 45000),
          ),
        );

        final createCall = log.firstWhere((c) => c.method == 'create');
        expect(createCall.arguments['timeouts'], {'stallMs': 45000});
      },
    );

    test('init omits timeouts when none are configured', () async {
      nextResult = <String, dynamic>{'cachePtr': 16, 'connectivityPtr': 0};
      await cache.init(defaultConfig());

      final createCall = log.firstWhere((c) => c.method == 'create');
      expect(createCall.arguments.containsKey('timeouts'), isFalse);
    });

    test(
      'init always sends the sync group, defaulting to repair-only',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 71, 'connectivityPtr': 0};
        await cache.init(defaultConfig());

        final createCall = log.firstWhere((c) => c.method == 'create');
        final sync = createCall.arguments['sync'] as Map;
        expect(sync['onStartup'], true);
        expect(sync['periodic'], false);
        expect(sync['intervalMs'], 3600000);
        expect(sync['removeOrphanedFiles'], false);
      },
    );

    test('init sends the logging config as names native can parse', () async {
      nextResult = <String, dynamic>{'cachePtr': 51, 'connectivityPtr': 0};
      await cache.init(defaultConfig());

      final createCall = log.firstWhere((c) => c.method == 'create');
      expect(createCall.arguments['logLevel'], 'warn');
      expect(createCall.arguments['redactUrls'], true);
      // No sink installed, so the native half logs to logcat / os_log rather
      // than paying for a channel hop per record.
      expect(createCall.arguments['forwardLogs'], false);
      expect(createCall.arguments['forwardTrace'], false);
      expect(createCall.arguments.containsKey('logStreamId'), isFalse);
      expect(createCall.arguments.containsKey('debug'), isFalse);
    });

    test(
      'init asks native to forward records once a logger is installed',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 52, 'connectivityPtr': 0};
        await cache.init(
          CacheConfig(
            basePath: '/data/mc-logs',
            logLevel: LogLevel.debug,
            logger: (_, _, _) {},
            forwardTrace: true,
            redactUrls: false,
          ),
        );

        final createCall = log.firstWhere((c) => c.method == 'create');
        expect(createCall.arguments['logLevel'], 'debug');
        expect(createCall.arguments['redactUrls'], false);
        expect(createCall.arguments['forwardLogs'], true);
        expect(createCall.arguments['forwardTrace'], true);
        expect(createCall.arguments['logStreamId'], isA<int>());
      },
    );

    test(
      'init forwards configIgnoreServerHeaders=1 when set on CacheConfig',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 123, 'connectivityPtr': 4};
        await cache.init(
          CacheConfig(
            basePath: '/data/mc-ish',
            maxSizeBytes: 100 * 1024 * 1024,
            ignoreServerHeaders: true,
          ),
        );

        final createCall = log.firstWhere((c) => c.method == 'create');
        expect(createCall.arguments['configIgnoreServerHeaders'], 1);
      },
    );

    test('init forwards configIgnoreServerHeaders=0 by default', () async {
      nextResult = <String, dynamic>{'cachePtr': 124, 'connectivityPtr': 4};
      await cache.init(defaultConfig());

      final createCall = log.firstWhere((c) => c.method == 'create');
      expect(createCall.arguments['configIgnoreServerHeaders'], 0);
    });

    test(
      'init forwards cache plugins: string shorthand + CachePluginConfig',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 301, 'connectivityPtr': 0};
        await cache.init(
          CacheConfig(
            basePath: '/data/mc-plugins',
            maxSizeBytes: 100 * 1024 * 1024,
            plugins: const [
              'simple-plugin',
              CachePluginConfig('encrypt', {
                'key': 42,
                'mode': 'xor',
                'verbose': true,
              }),
            ],
          ),
        );

        final createCall = log.firstWhere((c) => c.method == 'create');
        final plugins = createCall.arguments['plugins'] as List<Object?>;
        expect(plugins.length, 2);
        expect(plugins[0], {'type': 'simple-plugin'});
        expect(plugins[1], {
          'type': 'encrypt',
          'key': 42,
          'mode': 'xor',
          'verbose': true,
        });
      },
    );

    test('init forwards empty plugins list by default', () async {
      nextResult = <String, dynamic>{'cachePtr': 302, 'connectivityPtr': 0};
      await cache.init(defaultConfig());

      final createCall = log.firstWhere((c) => c.method == 'create');
      expect(createCall.arguments['plugins'], isEmpty);
    });

    test('init throws StateError when cachePtr is 0', () async {
      nextResult = <String, dynamic>{'cachePtr': 0, 'connectivityPtr': 0};
      expect(() => cache.init(defaultConfig()), throwsStateError);
    });

    test('dispose calls removeEvent for each listener then destroy', () async {
      await initWithDefaults();
      nextResult = 1;
      await cache.onEvent(EventType.downloadStarted.value);
      nextResult = 2;
      await cache.onEvent(EventType.downloadCompleted.value);
      log.clear();

      nextResult = null;
      await cache.dispose();

      final removeEvents = log.where((c) => c.method == 'removeEvent').toList();
      expect(removeEvents.length, 2);
      expect(log.last.method, 'destroy');
      expect(log.last.arguments['cachePtr'], 42);
    });

    test('dispose is idempotent', () async {
      await initWithDefaults();
      await cache.dispose();
      final firstCallCount = log.length;
      await cache.dispose();
      expect(log.length, firstCallCount);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Core API
  // ═══════════════════════════════════════════════════════════════

  group('Cookie bridge', () {
    // Dart's HttpClient keeps cookies in the VM, so these two calls are the
    // only way a Flutter login reaches the jar OkHttp and URLSession use.
    test(
      'cookiesLoad names the cache and the URL it is asking about',
      () async {
        await initWithDefaults();
        nextResult = 'sid=abc123; theme=dark';

        final header = await cache.cookiesLoad(
          'https://example.com/media/a.mp4',
        );

        expect(log[0].method, 'cookiesLoad');
        expect(log[0].arguments['cachePtr'], 42);
        expect(log[0].arguments['url'], 'https://example.com/media/a.mp4');
        expect(header, 'sid=abc123; theme=dark');
      },
    );

    test('cookiesLoad reads a store with nothing in it as empty', () async {
      await initWithDefaults();
      nextResult = null;
      expect(await cache.cookiesLoad('https://example.com/a'), '');
    });

    test('cookiesStore forwards the Set-Cookie lines unaltered', () async {
      await initWithDefaults();

      await cache.cookiesStore('https://example.com/login', const [
        'sid=abc123; Path=/; HttpOnly',
        'theme=dark; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT',
      ]);

      expect(log[0].method, 'cookiesStore');
      expect(log[0].arguments['cachePtr'], 42);
      expect(log[0].arguments['url'], 'https://example.com/login');
      expect(log[0].arguments['setCookie'], [
        'sid=abc123; Path=/; HttpOnly',
        'theme=dark; Path=/; Expires=Wed, 21 Oct 2026 07:28:00 GMT',
      ]);
    });
  });

  group('Strategies', () {
    test('create sends a bare type for a strategy without options', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 0};
      await cache.init(defaultConfig());
      final call = log.firstWhere((c) => c.method == 'create');
      expect(call.arguments['strategy'], 'cache-first');
      expect(call.arguments.containsKey('strategies'), isFalse);
    });

    test(
      'create sends descriptors for options and the strategies list',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 0};
        await cache.init(
          const CacheConfig(
            basePath: '/tmp/mc',
            strategy: NetworkFirst(fallbackAfterMs: 3000),
            strategies: [
              CacheStrategy('wifi-only', {'cellularMaxBytes': 5}),
            ],
          ),
        );
        final call = log.firstWhere((c) => c.method == 'create');
        expect(call.arguments['strategy'], {
          'type': 'network-first',
          'fallbackAfterMs': 3000,
        });
        expect(call.arguments['strategies'], [
          {'type': 'wifi-only', 'cellularMaxBytes': 5},
        ]);
      },
    );

    test('init keeps the cache-level type the core resolved', () async {
      nextResult = <String, dynamic>{
        'cachePtr': 1,
        'connectivityPtr': 0,
        'strategy': 'cache-first',
      };
      await cache.init(
        const CacheConfig(
          basePath: '/tmp/mc',
          strategy: CacheStrategy('never-registered'),
        ),
      );
      expect(cache.strategy, CacheStrategy.cacheFirst);
    });

    test('get sends a strategy\'s options as strategyConfigJson', () async {
      await initWithDefaults();
      nextResult = getReply({
        'src': '/c',
        'fromCache': true,
        'sizeBytes': 1,
        'cacheKey': 'k',
      });
      await cache.get(
        'https://cdn.example.com/a',
        const GetOptions(strategy: NetworkFirst(fallbackAfterMs: 250)),
      );
      expect(log[0].arguments['strategy'], 'network-first');
      expect(jsonDecode(log[0].arguments['strategyConfigJson'] as String), {
        'fallbackAfterMs': 250,
      });
    });

    test('get leaves an unset strategy off the wire', () async {
      await initWithDefaults();
      nextResult = getReply({
        'src': '/c',
        'fromCache': true,
        'sizeBytes': 1,
        'cacheKey': 'k',
      });
      await cache.get('https://cdn.example.com/a', const GetOptions());
      expect(log[0].arguments.containsKey('strategy'), isFalse);
      expect(log[0].arguments.containsKey('strategyConfigJson'), isFalse);
    });

    test('createSession sends the cache strategy as its type', () async {
      await initWithDefaults();
      nextResult = 9;
      await cache.createSession(
        'k',
        'https://cdn.example.com/v.mp4',
        VideoDownloadMode.progressive.value,
        CacheStrategy.cacheOnly,
      );
      expect(log[0].arguments['cacheStrategy'], 'cache-only');
    });
  });

  group('Core API', () {
    test('get serializes options and parses CachedMedia', () async {
      await initWithDefaults();
      nextResult = getReply({
        'src': '/cached/video.mp4',
        'fromCache': true,
        'sizeBytes': 2048,
        'cacheKey': 'video.mp4',
      });

      final result = await cache.get(
        'https://cdn.example.com/v.mp4',
        const GetOptions(strategy: CacheStrategy.networkFirst),
      );

      expect(log[0].method, 'get');
      expect(log[0].arguments['url'], 'https://cdn.example.com/v.mp4');
      expect(log[0].arguments['strategy'], 'network-first');
      expect(log[0].arguments.containsKey('strategyConfigJson'), isFalse);
      expect(result, isNotNull);
      expect(result!.src, '/cached/video.mp4');
      expect(result.fromCache, true);
      expect(result.sizeBytes, 2048);
      expect(result.fromFallback, isFalse);
    });

    test('get reads a plugin fallback', () async {
      await initWithDefaults();
      nextResult = getReply({
        'src': '/cached/placeholder.jpg',
        'fromCache': true,
        'fromFallback': true,
        'sizeBytes': 10,
        'cacheKey': 'placeholder',
      });
      final result = await cache.get(
        'https://cdn.example.com/offline.jpg',
        const GetOptions(),
      );
      expect(result!.fromFallback, isTrue);
      expect(result.cacheKey, 'placeholder');
    });

    test('get omits an unset strategy so native resolves it', () async {
      await initWithDefaults();
      nextResult = getReply({'src': '/cached/v.mp4', 'cacheKey': 'v.mp4'});

      await cache.get('https://cdn.example.com/v.mp4', const GetOptions());

      expect(log[0].method, 'get');
      expect((log[0].arguments as Map).containsKey('strategy'), isFalse);
    });

    test('get sends only the timeouts the caller set', () async {
      await initWithDefaults();
      nextResult = getReply({'src': '/cached/v.mp4', 'cacheKey': 'v.mp4'});

      await cache.get(
        'https://cdn.example.com/v.mp4',
        const GetOptions(timeouts: TransportTimeouts(connectMs: 2000)),
      );

      final args = log[0].arguments as Map;
      expect(args['connectTimeoutMs'], 2000);
      expect(args.containsKey('stallTimeoutMs'), isFalse);
    });

    test('get sends maxInMemoryBodyBytes only when set', () async {
      await initWithDefaults();
      nextResult = getReply({'src': '/cached/v.mp4', 'cacheKey': 'v.mp4'});
      await cache.get(
        'https://cdn.example.com/v.mp4',
        const GetOptions(maxInMemoryBodyBytes: 2048),
      );
      expect((log[0].arguments as Map)['maxInMemoryBodyBytes'], 2048);

      log.clear();
      nextResult = getReply({'src': '/cached/v.mp4', 'cacheKey': 'v.mp4'});
      await cache.get('https://cdn.example.com/v.mp4', const GetOptions());
      expect(
        (log[0].arguments as Map).containsKey('maxInMemoryBodyBytes'),
        isFalse,
      );
    });

    // Several handles on one key share a single native transfer, so a cancel
    // has to name its caller or it abandons the bytes for all of them. These
    // two guard the wire; the refcount semantics live in the native suite.
    test('get carries the caller identity that cancel will withdraw', () async {
      await initWithDefaults();
      nextResult = getReply({
        'src': '/cached/video.mp4',
        'fromCache': true,
        'sizeBytes': 2048,
        'cacheKey': 'video.mp4',
      });

      await cache.get(
        'https://cdn.example.com/v.mp4',
        const GetOptions(),
        requestId: 77,
      );

      expect(log[0].arguments['requestId'], 77);
    });

    test('get omits the identity when there is no handle to cancel', () async {
      await initWithDefaults();
      nextResult = getReply({
        'src': '/cached/video.mp4',
        'fromCache': true,
        'sizeBytes': 2048,
        'cacheKey': 'video.mp4',
      });

      await cache.get('https://cdn.example.com/v.mp4', const GetOptions());

      expect(log[0].arguments.containsKey('requestId'), isFalse);
    });

    test(
      'cancelDownload withdraws one caller when given an identity',
      () async {
        await initWithDefaults();
        await cache.cancelDownload('video.mp4', requestId: 77);

        expect(log[0].method, 'cancelDownload');
        expect(log[0].arguments['cacheKey'], 'video.mp4');
        expect(log[0].arguments['requestId'], 77);
      },
    );

    test(
      'cancelDownload without an identity stops the download outright',
      () async {
        await initWithDefaults();
        await cache.cancelDownload('video.mp4');

        expect(log[0].arguments.containsKey('requestId'), isFalse);
      },
    );

    test('get returns null on empty result', () async {
      await initWithDefaults();
      nextResult = getReply({'src': '', 'fromCache': false, 'sizeBytes': 0});
      final result = await cache.get(
        'https://cdn.example.com/missing.mp4',
        const GetOptions(),
      );
      expect(result, isNull);
    });

    test('get reads a network-only body from the reply, not a file', () async {
      await initWithDefaults();
      final warned = <String>[];
      nextResult = getReply({
        'src': '',
        'fromCache': false,
        'sizeBytes': 0,
        'cacheKey': 'live.json',
      }, body: Uint8List.fromList(utf8.encode('{"held":"in memory"}')));

      final result = await cache.get(
        'https://cdn.example.com/live.json',
        const GetOptions(strategy: CacheStrategy.networkOnly),
        onEmptySrcRead: warned.add,
      );

      expect(result, isNotNull);
      expect(utf8.decode(inMemoryBodyOf(result!)!), '{"held":"in memory"}');
      expect(result.src, '');
      expect(warned, ['live.json']);
    });

    test('has returns true/false from native', () async {
      await initWithDefaults();
      nextResult = true;
      expect(await cache.has('key1'), true);
      expect(log[0].arguments['cacheKey'], 'key1');
    });

    test('invalidate sends correct key', () async {
      await initWithDefaults();
      await cache.invalidate('key1');
      expect(log[0].method, 'invalidate');
      expect(log[0].arguments['cacheKey'], 'key1');
    });

    test('invalidateMany sends the keys and returns the count', () async {
      await initWithDefaults();
      nextResult = 2;
      final count = await cache.invalidateMany(['key1', 'key2']);
      expect(count, 2);
      expect(log[0].method, 'invalidateMany');
      expect(log[0].arguments['cacheKeys'], ['key1', 'key2']);
    });

    test('invalidateMany with no keys never reaches native', () async {
      await initWithDefaults();
      expect(await cache.invalidateMany([]), 0);
      expect(log, isEmpty);
    });

    test('invalidateByTag returns count from native', () async {
      await initWithDefaults();
      nextResult = 5;
      final count = await cache.invalidateByTag('video');
      expect(count, 5);
      expect(log[0].arguments['tag'], 'video');
    });

    test('invalidation is hard unless soft is asked for', () async {
      await initWithDefaults();
      await cache.invalidate('key1');
      await cache.invalidate('key1', mode: InvalidationMode.soft);
      await cache.invalidateMany(['key1'], mode: InvalidationMode.soft);
      await cache.invalidateByTag('video', mode: InvalidationMode.soft);
      expect(log.map((c) => c.arguments['soft']), [false, true, true, true]);
    });

    test(
      'revalidate sends the key and force, then reads the entry back',
      () async {
        await initWithDefaults();
        TestDefaultBinaryMessengerBinding.instance.defaultBinaryMessenger
            .setMockMethodCallHandler(const MethodChannel('media_cache'), (
              MethodCall call,
            ) async {
              log.add(call);
              if (call.method == 'revalidate') {
                return jsonEncode({
                  'status': 'not-modified',
                  'cacheKey': 'key1',
                  'sizeBytes': 3,
                  'uri': '/c/key1',
                });
              }
              return null;
            });

        final r = await cache.revalidate('key1', force: true);

        expect(r.status, RevalidateStatus.notModified);
        expect(r.cacheKey, 'key1');
        expect(r.error, isNull);
        expect(log[0].method, 'revalidate');
        expect(log[0].arguments['cacheKey'], 'key1');
        expect(log[0].arguments['force'], true);
        expect(log[1].method, 'getEntry');
      },
    );

    test(
      'a failed revalidate carries its code and skips the entry read',
      () async {
        await initWithDefaults();
        nextResult = jsonEncode({
          'status': 'failed',
          'cacheKey': 'gone',
          'sizeBytes': 0,
          'uri': '',
          'error': 'no cached entry for this key',
          'errorCode': 'ENTRY_NOT_FOUND',
        });

        final r = await cache.revalidate('gone');

        expect(r.status, RevalidateStatus.failed);
        expect(r.errorCode, 'ENTRY_NOT_FOUND');
        expect(r.error, 'no cached entry for this key');
        expect(r.entry, isNull);
        expect(log.single.arguments['force'], false);
      },
    );

    test('an unsupported revalidate carries its reason', () async {
      await initWithDefaults();
      nextResult = jsonEncode({
        'status': 'unsupported',
        'cacheKey': 'clip',
        'sizeBytes': 0,
        'uri': '',
        'reason': 'video',
      });

      final r = await cache.revalidate('clip');

      expect(r.status, RevalidateStatus.unsupported);
      expect(r.reason, 'video');
      expect(log, hasLength(1));
    });

    test('revalidate status wire names round-trip', () {
      for (final s in RevalidateStatus.values) {
        expect(RevalidateStatus.fromWireName(s.wireName), s);
        expect(RevalidateStatus.fromNative(s.index), s);
      }
      expect(RevalidateStatus.fromWireName('bogus'), RevalidateStatus.failed);
      expect(RevalidateStatus.fromNative(99), RevalidateStatus.failed);
    });

    test('clear sends deleteAll', () async {
      await initWithDefaults();
      await cache.clear();
      expect(log[0].method, 'clear');
      expect(log[0].arguments['cachePtr'], 42);
    });

    test('pin/unpin send correct args', () async {
      await initWithDefaults();
      await cache.pin('pinned-key');
      expect(log[0].method, 'pin');
      expect(log[0].arguments['cacheKey'], 'pinned-key');

      log.clear();
      await cache.unpin('pinned-key');
      expect(log[0].method, 'unpin');
      expect(log[0].arguments['cacheKey'], 'pinned-key');
    });

    test('stats parses CacheStats from native JSON', () async {
      await initWithDefaults();
      nextResult = jsonEncode({
        'totalSizeBytes': 5000,
        'maxSizeBytes': 100000,
        'entryCount': 10,
        'usagePercent': 5.0,
        'activeDownloads': 2,
        'queuedDownloads': 1,
      });
      final s = await cache.stats();
      expect(s.totalSizeBytes, 5000);
      expect(s.maxSizeBytes, 100000);
      expect(s.entryCount, 10);
      expect(s.usagePercent, 5.0);
    });

    test('metrics parses CacheMetrics', () async {
      await initWithDefaults();
      nextResult = jsonEncode({
        'totalRequests': 100,
        'cacheHits': 80,
        'cacheMisses': 20,
        'hitRate': 0.8,
        'totalBytesDownloaded': 50000,
        'totalBytesServedFromCache': 200000,
        'bandwidthSaved': 150000,
        'bandwidthSavedPercent': 75.0,
        'avgCacheLatencyMs': 2.5,
        'avgNetworkLatencyMs': 150.0,
        'totalErrors': 3,
        'totalRetries': 7,
        'failedDownloads': 1,
        'activeDownloads': 0,
        'queuedDownloads': 2,
        'completedDownloads': 99,
      });
      final m = await cache.metrics();
      expect(m.totalRequests, 100);
      expect(m.cacheHits, 80);
      expect(m.hitRate, 0.8);
      expect(m.bandwidthSavedPercent, 75.0);
      // Both native halves send these two; this type declared neither, so
      // they were decoded and discarded. Non-zero on purpose - the fields
      // default to 0, so a payload of zeros would pass without the parse.
      expect(m.totalRetries, 7);
      expect(m.queuedDownloads, 2);
    });

    test('resetMetrics calls native', () async {
      await initWithDefaults();
      await cache.resetMetrics();
      expect(log[0].method, 'resetMetrics');
    });

    test('markActive forwards cachePtr only', () async {
      await initWithDefaults();
      await cache.markActive();
      expect(log[0].method, 'markActive');
      expect(log[0].arguments['cachePtr'], 42);
      expect(log[0].arguments.length, 1);
    });

    test('cancelAllDownloads forwards cachePtr only', () async {
      await initWithDefaults();
      await cache.cancelAllDownloads();
      expect(log[0].method, 'cancelAllDownloads');
      expect(log[0].arguments['cachePtr'], 42);
      expect(log[0].arguments.length, 1);
    });

    test('runProactiveSweep returns evicted count from native', () async {
      await initWithDefaults();
      nextResult = 7;
      final n = await cache.runProactiveSweep();
      expect(n, 7);
      expect(log[0].method, 'runProactiveSweep');
      expect(log[0].arguments['cachePtr'], 42);
    });

    test('runIdleSweep returns evicted count from native', () async {
      await initWithDefaults();
      nextResult = 3;
      final n = await cache.runIdleSweep();
      expect(n, 3);
      expect(log[0].method, 'runIdleSweep');
    });

    test('runBackgroundSweep returns evicted count from native', () async {
      await initWithDefaults();
      nextResult = 2;
      final n = await cache.runBackgroundSweep();
      expect(n, 2);
      expect(log[0].method, 'runBackgroundSweep');
    });

    test('sweep methods fall back to 0 when native returns null', () async {
      await initWithDefaults();
      nextResult = null;
      expect(await cache.runProactiveSweep(), 0);
      expect(await cache.runIdleSweep(), 0);
      expect(await cache.runBackgroundSweep(), 0);
    });

    test('listAll parses array of CacheEntry', () async {
      await initWithDefaults();
      nextResult = jsonEncode([
        {
          'cacheKey': 'k1',
          'url': 'https://cdn.example.com/1.mp4',
          'totalSize': 1000,
          'cachedBytes': 1000,
          'complete': true,
          'createdAt': 1700000000,
          'lastAccessedAt': 1700001000,
          'expiresAt': 0,
          'pinned': false,
        },
        {
          'cacheKey': 'k2',
          'url': 'https://cdn.example.com/2.mp4',
          'totalSize': 2000,
          'cachedBytes': 500,
          'complete': false,
          'createdAt': 1700000000,
          'lastAccessedAt': 1700001000,
          'expiresAt': 0,
        },
      ]);
      final entries = await cache.listAll();
      expect(entries.length, 2);
      expect(entries[0].cacheKey, 'k1');
      expect(entries[0].complete, true);
      expect(entries[1].cachedBytes, 500);
    });

    test('sync parses SyncResult', () async {
      await initWithDefaults();
      nextResult = jsonEncode({
        'orphanedEntries': 2,
        'orphanedFiles': 3,
        'removedFiles': 3,
        'repairedEntries': 4,
      });
      final result = await cache.sync();
      expect(result.orphanedEntries, 2);
      expect(result.removedFiles, 3);
      expect(result.repairedEntries, 4);
    });

    test(
      'a bare sync omits removeOrphans so native inherits the config',
      () async {
        await initWithDefaults();
        nextResult = jsonEncode({
          'orphanedEntries': 0,
          'orphanedFiles': 0,
          'removedFiles': 0,
        });
        await cache.sync();
        final call = log.firstWhere((c) => c.method == 'sync');
        expect(call.arguments.containsKey('removeOrphans'), isFalse);
      },
    );

    test('an explicit removeOrphans crosses as given', () async {
      await initWithDefaults();
      nextResult = jsonEncode({
        'orphanedEntries': 0,
        'orphanedFiles': 0,
        'removedFiles': 0,
      });
      await cache.sync(removeOrphans: false);
      final call = log.firstWhere((c) => c.method == 'sync');
      expect(call.arguments['removeOrphans'], false);
    });

    test(
      'listChunks parses chunk entries with chunkIndex + filename',
      () async {
        await initWithDefaults();
        nextResult = jsonEncode([
          {
            'cacheKey': 'video-1#chunk-0',
            'url': 'https://cdn.example.com/v.mp4',
            'totalSize': 500000,
            'cachedBytes': 500000,
            'complete': true,
            'createdAt': 1700000000,
            'lastAccessedAt': 1700001000,
            'expiresAt': 0,
            'pinned': false,
            'chunkIndex': 0,
            'filename': 'video-1_0.bin',
          },
          {
            'cacheKey': 'video-1#chunk-1',
            'url': 'https://cdn.example.com/v.mp4',
            'totalSize': 500000,
            'cachedBytes': 250000,
            'complete': false,
            'createdAt': 1700000000,
            'lastAccessedAt': 1700001000,
            'expiresAt': 0,
            'chunkIndex': 1,
            'filename': 'video-1_1.bin',
          },
        ]);
        final chunks = await cache.listChunks('video-1');
        expect(log[0].method, 'listChunks');
        expect(log[0].arguments['cachePtr'], 42);
        expect(log[0].arguments['cacheKey'], 'video-1');
        expect(chunks.length, 2);
        expect(chunks[0].chunkIndex, 0);
        expect(chunks[0].filename, 'video-1_0.bin');
        expect(chunks[0].complete, true);
        expect(chunks[1].chunkIndex, 1);
        expect(chunks[1].cachedBytes, 250000);
      },
    );

    test('listChunks returns empty list when native returns empty', () async {
      await initWithDefaults();
      nextResult = jsonEncode(<Map<String, dynamic>>[]);
      final chunks = await cache.listChunks('unknown-key');
      expect(chunks, isEmpty);
    });

    test('setVideoEvictionMode forwards key + mode', () async {
      await initWithDefaults();
      nextResult = true;
      final ok = await cache.setVideoEvictionMode('video-1', VideoShape.chunk);
      expect(ok, isTrue);
      expect(log[0].method, 'setVideoEvictionMode');
      expect(log[0].arguments['cachePtr'], 42);
      expect(log[0].arguments['cacheKey'], 'video-1');
      expect(log[0].arguments['mode'], 'chunk');
    });

    test('setVideoEvictionMode reports a refusal from native', () async {
      await initWithDefaults();
      nextResult = false;
      expect(
        await cache.setVideoEvictionMode('whole-video', VideoShape.chunk),
        isFalse,
      );
    });

    test(
      'listChunks maps the entry videoEvictionMode to a VideoShape',
      () async {
        await initWithDefaults();
        nextResult = jsonEncode([
          {'cacheKey': 'video-1#chunk:0', 'videoEvictionMode': 'chunk'},
          {'cacheKey': 'video-1#chunk:1', 'videoEvictionMode': 'whole'},
          {'cacheKey': 'video-1#chunk:2'},
          {'cacheKey': 'video-1#chunk:3', 'videoEvictionMode': 'video'},
        ]);
        final chunks = await cache.listChunks('video-1');
        expect(chunks[0].videoEvictionMode, VideoShape.chunk);
        expect(chunks[1].videoEvictionMode, VideoShape.whole);
        expect(chunks[2].videoEvictionMode, isNull);
        // "video" is the retired vocabulary, not a synonym for "whole".
        expect(chunks[3].videoEvictionMode, isNull);
      },
    );
  });

  // ═══════════════════════════════════════════════════════════════
  // Streaming
  // ═══════════════════════════════════════════════════════════════

  group('Streaming', () {
    test('createSession returns session pointer', () async {
      await initWithDefaults();
      nextResult = 123;
      final ptr = await cache.createSession(
        'key1',
        'https://cdn.example.com/v.mp4',
        VideoDownloadMode.progressive.value,
        CacheStrategy.cacheFirst,
      );
      expect(ptr, 123);
      expect(log[0].method, 'createSession');
      expect(log[0].arguments['cacheKey'], 'key1');
      expect(log[0].arguments['downloadMode'], 0);
    });

    test('readBlocking returns Uint8List from native', () async {
      await initWithDefaults();
      nextResult = Uint8List.fromList([1, 2, 3, 4, 5]);
      final data = await cache.readBlocking('k', 0, 5);
      expect(data.length, 5);
      expect(data[0], 1);
      expect(log[0].arguments['offset'], 0);
      expect(log[0].arguments['length'], 5);
    });

    test('readBlocking returns empty for zero-length range', () async {
      await initWithDefaults();
      final data = await cache.readBlocking('k', 5, 5);
      expect(data.length, 0);
      expect(log, isEmpty);
    });

    test(
      'sessionReadBlocking reads through the session, not the key',
      () async {
        await initWithDefaults();
        nextResult = Uint8List.fromList([9, 8, 7]);
        final data = await cache.sessionReadBlocking(123, 10, 13);
        expect(data, [9, 8, 7]);
        expect(log[0].method, 'sessionReadBlocking');
        expect(log[0].arguments['sessionPtr'], 123);
        expect(log[0].arguments['offset'], 10);
        expect(log[0].arguments['length'], 3);
        expect(log[0].arguments.containsKey('cacheKey'), isFalse);
      },
    );

    test('sessionTotalSize asks the session', () async {
      await initWithDefaults();
      nextResult = 4096;
      expect(await cache.sessionTotalSize(123), 4096);
      expect(log[0].method, 'sessionTotalSize');
      expect(log[0].arguments['sessionPtr'], 123);
    });

    test('getTotalSize returns size', () async {
      await initWithDefaults();
      nextResult = 65536;
      final size = await cache.getTotalSize('k');
      expect(size, 65536);
      expect(log[0].method, 'getTotalSize');
    });

    test('bufferedRanges parses ByteRange list', () async {
      await initWithDefaults();
      nextResult = <int>[0, 1000, 5000, 8000];
      final ranges = await cache.bufferedRanges('k');
      expect(ranges.length, 2);
      expect(ranges[0].fromBytes, 0);
      expect(ranges[0].toBytes, 1000);
      expect(ranges[1].fromBytes, 5000);
      expect(ranges[1].toBytes, 8000);
    });

    test('destroySession sends sessionPtr', () async {
      await initWithDefaults();
      await cache.destroySession(123);
      expect(log[0].method, 'destroySession');
      expect(log[0].arguments['sessionPtr'], 123);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Type serialization
  // ═══════════════════════════════════════════════════════════════

  group('Type serialization', () {
    test('CacheConfig sends eviction policy string', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      final config = CacheConfig(basePath: '/tmp', evictionPolicy: 'lfu');
      await cache.init(config);
      expect(log[0].arguments['evictionPolicy'], 'lfu');
    });

    test('CacheConfig sends EvictionPolicyWithConfig map', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      final config = CacheConfig(
        basePath: '/tmp',
        evictionPolicy: const EvictionPolicyWithConfig('priority', {
          'threshold': 0.5,
          'maxAge': 86400000,
        }),
      );
      await cache.init(config);
      final sent = log[0].arguments['evictionPolicy'] as Map;
      expect(sent['type'], 'priority');
      expect(sent['threshold'], 0.5);
      expect(sent['maxAge'], 86400000);
    });

    test('CacheConfig sends sweep and decay flags', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      final config = CacheConfig(
        basePath: '/tmp',
        proactiveSweep: const ProactiveSweepConfig(
          enabled: true,
          targetPercent: 80.0,
          intervalHours: 6.0,
        ),
        idleCacheDecay: const IdleCacheDecayConfig(
          enabled: true,
          halfLifeDays: 14.0,
        ),
      );
      await cache.init(config);
      expect(log[0].arguments['proactiveSweepEnabled'], 1);
      expect(log[0].arguments['proactiveSweepTargetPct'], 80.0);
      expect(log[0].arguments['idleDecayEnabled'], 1);
      expect(log[0].arguments['idleDecayHalfLifeDays'], 14.0);
    });

    test('CacheConfig sends the chosen video shape', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      final config = CacheConfig(
        basePath: '/tmp',
        videoStorageMode: VideoShape.chunk,
        videoEvictionMode: VideoShape.chunk,
        chunkSizeBytes: 8 * 1024 * 1024,
      );
      await cache.init(config);
      expect(log[0].arguments['videoStorageMode'], 'chunk');
      expect(log[0].arguments['videoEvictionMode'], 'chunk');
      expect(log[0].arguments['chunkSizeBytes'], 8 * 1024 * 1024);
    });

    test(
      'CacheConfig omits an unset video shape rather than sending "whole"',
      () async {
        nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
        await cache.init(CacheConfig(basePath: '/tmp'));
        // An explicit `whole` refuses chunk eviction where an unset one promotes
        // storage instead, so defaulting the key would change what the core does.
        expect(log[0].arguments.containsKey('videoStorageMode'), isFalse);
        expect(log[0].arguments.containsKey('videoEvictionMode'), isFalse);
        expect(log[0].arguments['chunkSizeBytes'], 4 * 1024 * 1024);
      },
    );

    test('CacheConfig sends an explicit whole shape', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      await cache.init(
        CacheConfig(basePath: '/tmp', videoStorageMode: VideoShape.whole),
      );
      expect(log[0].arguments['videoStorageMode'], 'whole');
      expect(log[0].arguments.containsKey('videoEvictionMode'), isFalse);
    });

    test('CacheConfig.retry is serialised to retryConfigJson', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      await cache.init(
        CacheConfig(
          basePath: '/tmp',
          retry: const RetryConfig(
            http: HttpRetryConfig(
              maxRetries: 2,
              backoff: RetryBackoff.linear,
              backoffDelayMs: 500,
              maxBackoffDelayMs: 10000,
              backoffJitter: 0.3,
              perStatusCode: {
                503: StatusCodeRetryConfig(
                  retry: true,
                  maxRetries: 5,
                  backoffMs: 2000,
                ),
              },
            ),
            transport: TransportRetryConfig(waitForReconnect: false),
          ),
        ),
      );

      final arg = log[0].arguments['retryConfigJson'] as String;
      final decoded = jsonDecode(arg) as Map<String, dynamic>;
      final http = decoded['http'] as Map<String, dynamic>;
      expect(http['maxRetries'], 2);
      expect(http['backoff'], 'linear');
      expect(http['backoffDelayMs'], 500);
      expect(http['maxBackoffDelayMs'], 10000);
      expect(http['backoffJitter'], 0.3);
      final transport = decoded['transport'] as Map<String, dynamic>;
      expect(transport['waitForReconnect'], false);
      expect((http['perStatusCode'] as Map)['503'], {
        'retry': true,
        'backoffMs': 2000,
        'maxRetries': 5,
      });
    });

    test('GetOptions.retry is serialised on per-request get', () async {
      await initWithDefaults();
      nextResult = getReply({'src': '', 'fromCache': false, 'sizeBytes': 0});
      await cache.get(
        'https://x',
        const GetOptions(
          retry: RetryConfig(
            http: HttpRetryConfig(maxRetries: 7, enabled: true),
          ),
        ),
      );
      final arg = log[0].arguments['retryConfigJson'] as String;
      final decoded = jsonDecode(arg) as Map<String, dynamic>;
      final http = decoded['http'] as Map<String, dynamic>;
      expect(http['maxRetries'], 7);
      expect(http['enabled'], true);
    });

    test('CacheConfig.retry null omits retryConfigJson', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      await cache.init(defaultConfig());
      expect(log[0].arguments['retryConfigJson'], isNull);
    });

    test('disposed cache throws StateError on API calls', () async {
      await initWithDefaults();
      await cache.dispose();

      expect(() => cache.get('url', const GetOptions()), throwsStateError);
      expect(() => cache.has('cacheKey'), throwsStateError);
      expect(() => cache.invalidate('cacheKey'), throwsStateError);
      expect(() => cache.stats(), throwsStateError);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // put()
  // ═══════════════════════════════════════════════════════════════
  //
  // Mirror the §put-* rows in TEST_MATRIX.md. Each test exercises
  // one branch of the cross-SDK `MediaCache.put` contract through
  // the Flutter MethodChannel. The native side (handlePut in the
  // Kotlin / ObjC++ plugins) is mocked out via the binary messenger
  // - we only assert the wire shape Dart sends and the parsing of
  // the returned key string.

  group('put()', () {
    test('put with url forwards bytes and resolves to native key', () async {
      await initWithDefaults();
      nextResult = 'returned-key-from-native';

      final data = Uint8List.fromList([1, 2, 3, 4, 5, 6, 7, 8]);
      final cacheKey = await cache.put(
        'https://cdn.example.com/asset.bin',
        data,
        const PutOptions(),
      );

      expect(cacheKey, 'returned-key-from-native');
      final call = log.firstWhere((c) => c.method == 'put');
      expect(call.arguments['url'], 'https://cdn.example.com/asset.bin');
      // Uint8List crosses the platform channel as the standard codec's
      // typed-data variant - the framework hands it back as a Uint8List
      // on the receiving end (no base64). We only need to verify the
      // bytes round-trip with the same length / contents here.
      final sent = call.arguments['data'];
      expect(sent, isA<Uint8List>());
      expect((sent as Uint8List).length, 8);
      expect(sent[0], 1);
      expect(sent[7], 8);
      expect(call.arguments['cachePtr'], 42);
    });

    test('put with url=null forwards cacheKey and key-only entry', () async {
      await initWithDefaults();
      nextResult = 'put-keyless';

      final data = Uint8List.fromList([10, 20, 30]);
      final cacheKey = await cache.put(
        null,
        data,
        const PutOptions(cacheKey: 'put-keyless'),
      );

      expect(cacheKey, 'put-keyless');
      final call = log.firstWhere((c) => c.method == 'put');
      // `url` must be sent as null - Dart standard codec preserves this
      // and the native plugins use the null/empty check to flag the
      // entry as non-refetchable.
      expect(call.arguments['url'], isNull);
      expect(call.arguments['cacheKey'], 'put-keyless');
    });

    test('put serialises persistable defaults and headers', () async {
      await initWithDefaults();
      nextResult = 'k';

      await cache.put(
        'https://cdn.example.com/asset.bin',
        Uint8List.fromList([1, 2, 3]),
        const PutOptions(
          strategy: CacheStrategy.staleWhileRevalidate,
          priority: DownloadPriority.high,
          ignoreServerHeaders: true,
          headers: {'X-Test': 'put', 'Authorization': 'Bearer xyz'},
          credentials: 'include',
          naming: 'uuid',
          filename: 'asset.bin',
          version: 'v2',
          tags: ['a', 'b'],
          ttl: 3600,
        ),
      );

      final call = log.firstWhere((c) => c.method == 'put');
      expect(call.arguments['strategy'], 'stale-while-revalidate');
      expect(call.arguments['priority'], DownloadPriority.high.value);
      expect(call.arguments['prioritySet'], 1);
      expect(call.arguments['ignoreServerHeaders'], 1);
      expect(call.arguments['credentials'], 'include');
      expect(call.arguments['naming'], 'uuid');
      expect(call.arguments['filename'], 'asset.bin');
      expect(call.arguments['version'], 'v2');
      expect(call.arguments['ttl'], 3600);
      expect(call.arguments['tags'], ['a', 'b']);
      // Headers are split into parallel arrays so ordering is preserved
      // on the receive side without needing a Map<dynamic,dynamic> dance.
      expect(call.arguments['headerKeys'], ['X-Test', 'Authorization']);
      expect(call.arguments['headerValues'], ['put', 'Bearer xyz']);
    });

    test('put forwards retry config as JSON when provided', () async {
      await initWithDefaults();
      nextResult = 'k';

      await cache.put(
        'https://cdn.example.com/x',
        Uint8List.fromList([1]),
        const PutOptions(
          retry: RetryConfig(
            http: HttpRetryConfig(
              maxRetries: 4,
              backoff: RetryBackoff.exponential,
              backoffDelayMs: 250,
            ),
          ),
        ),
      );

      final call = log.firstWhere((c) => c.method == 'put');
      final json = call.arguments['retryConfigJson'] as String;
      final decoded = jsonDecode(json) as Map<String, dynamic>;
      final http = decoded['http'] as Map<String, dynamic>;
      expect(http['maxRetries'], 4);
      expect(http['backoff'], 'exponential');
      expect(http['backoffDelayMs'], 250);
    });

    test('put throws StateError when native returns null', () async {
      await initWithDefaults();
      nextResult = null;

      // Dart facade contract: empty/null return = native plugin error.
      // Surface as StateError so callers can distinguish "put returned
      // a key but the entry vanished later" from "the put itself failed".
      expect(
        () => cache.put(
          'https://cdn.example.com/asset.bin',
          Uint8List.fromList([1]),
          const PutOptions(),
        ),
        throwsStateError,
      );
    });

    // ── putFromPath: file-install wire-shape ─────────────────────────────
    //
    // Dart-side contract for `putFromPath` mirrors `put` except the bytes
    // are replaced by a `srcPath` string + `move` boolean. The native
    // handlers (handlePutFromPath in the Kotlin / ObjC++ plugins) are
    // mocked via the binary messenger; we only assert the wire shape Dart
    // sends so the parity matrix doesn't drift.

    test('putFromPath sends srcPath + move + persistable defaults', () async {
      await initWithDefaults();
      nextResult = 'https://cdn.example.com/from-path.bin';

      final cacheKey = await cache.putFromPath(
        'https://cdn.example.com/from-path.bin',
        '/tmp/source.bin',
        true,
        const PutOptions(
          strategy: CacheStrategy.networkFirst,
          headers: {'X-A': '1'},
          filename: 'override.bin',
          tags: ['t1'],
        ),
      );

      expect(cacheKey, 'https://cdn.example.com/from-path.bin');
      final call = log.firstWhere((c) => c.method == 'putFromPath');
      expect(call.arguments['url'], 'https://cdn.example.com/from-path.bin');
      expect(call.arguments['srcPath'], '/tmp/source.bin');
      expect(call.arguments['move'], true);
      expect(call.arguments['strategy'], 'network-first');
      expect(call.arguments['filename'], 'override.bin');
      expect(call.arguments['tags'], ['t1']);
      expect(call.arguments['headerKeys'], ['X-A']);
      expect(call.arguments['headerValues'], ['1']);
      // Bytes MUST NOT cross the channel - the whole point of putFromPath
      // is to skip the JS/Dart-buffer round trip.
      expect(call.arguments.containsKey('data'), isFalse);
    });

    test('putFromPath copy-mode (move=false) preserves wire shape', () async {
      await initWithDefaults();
      nextResult = 'k';

      await cache.putFromPath(
        'https://cdn.example.com/from-path-copy.bin',
        '/tmp/src.bin',
        false,
        const PutOptions(),
      );

      final call = log.firstWhere((c) => c.method == 'putFromPath');
      expect(call.arguments['move'], false);
      expect(call.arguments['srcPath'], '/tmp/src.bin');
    });

    test('putFromPath sends url=null for keyless puts', () async {
      await initWithDefaults();
      nextResult = 'local:asset/1';

      final cacheKey = await cache.putFromPath(
        null,
        '/tmp/src.bin',
        true,
        const PutOptions(cacheKey: 'local:asset/1'),
      );

      expect(cacheKey, 'local:asset/1');
      final call = log.firstWhere((c) => c.method == 'putFromPath');
      expect(call.arguments['url'], isNull);
      expect(call.arguments['cacheKey'], 'local:asset/1');
      expect(call.arguments['move'], true);
    });

    test('putFromPath throws StateError when native returns null', () async {
      await initWithDefaults();
      nextResult = null;
      expect(
        () => cache.putFromPath(
          'https://cdn.example.com/x.bin',
          '/tmp/src.bin',
          false,
          const PutOptions(),
        ),
        throwsStateError,
      );
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // TTL - 0 is a value, null is an absence
  //
  // The channel has no `undefined`, so null becomes -1 on the wire. A TTL of
  // 0 therefore has to arrive as 0: it means "expire immediately", which is
  // what makes the next read revalidate rather than serve the cached copy
  // forever.
  // ═══════════════════════════════════════════════════════════════

  group('TTL marshalling', () {
    test('put sends 0 as 0 and null as absent', () async {
      await initWithDefaults();
      nextResult = 'k';

      await cache.put(
        'https://cdn.example.com/x',
        Uint8List.fromList([1]),
        const PutOptions(ttl: 0),
      );
      expect(log.firstWhere((c) => c.method == 'put').arguments['ttl'], 0);

      log.clear();
      await cache.put(
        'https://cdn.example.com/y',
        Uint8List.fromList([1]),
        const PutOptions(),
      );
      final absent = log.firstWhere((c) => c.method == 'put').arguments['ttl'];
      expect(absent == null || absent == -1, isTrue);
    });

    test('createVideoMemberStore sends every 0 through as 0', () async {
      await initWithDefaults();
      nextResult = 1;

      await cache.createVideoMemberStore(
        const VideoMemberStoreConfig(
          ttl: 0,
          manifestTtl: 0,
          segmentTtl: 0,
          keyTtl: 0,
        ),
      );

      final call = log.firstWhere((c) => c.method == 'createVideoMemberStore');
      expect(call.arguments['ttl'], 0);
      expect(call.arguments['manifestTtl'], 0);
      expect(call.arguments['segmentTtl'], 0);
      expect(call.arguments['keyTtl'], 0);
    });

    test('createVideoMemberStore sends unset TTLs as -1', () async {
      await initWithDefaults();
      nextResult = 1;

      await cache.createVideoMemberStore(const VideoMemberStoreConfig());

      final call = log.firstWhere((c) => c.method == 'createVideoMemberStore');
      expect(call.arguments['ttl'], -1);
      expect(call.arguments['manifestTtl'], -1);
      expect(call.arguments['segmentTtl'], -1);
      expect(call.arguments['keyTtl'], -1);
    });
  });

  // ═══════════════════════════════════════════════════════════════
  // Video shape
  // ═══════════════════════════════════════════════════════════════

  group('Video shape', () {
    test('every shape round-trips through its wire value', () {
      for (final shape in VideoShape.values) {
        expect(VideoShape.fromWire(shape.wireValue), shape);
      }
      expect(VideoShape.whole.wireValue, 'whole');
      expect(VideoShape.chunk.wireValue, 'chunk');
    });

    test('an unreadable wire value is unset, not whole', () {
      expect(VideoShape.fromWire(null), isNull);
      expect(VideoShape.fromWire(''), isNull);
      expect(VideoShape.fromWire('sparse'), isNull);
      expect(VideoShape.fromWire('WHOLE'), isNull);
      // The retired granularity vocabulary is gone, not aliased.
      expect(VideoShape.fromWire('video'), isNull);
    });

    test('per-session shape overrides the cache-level one', () async {
      nextResult = <String, dynamic>{'cachePtr': 1, 'connectivityPtr': 1};
      await cache.init(
        CacheConfig(
          basePath: '/tmp',
          videoStorageMode: VideoShape.whole,
          videoEvictionMode: VideoShape.whole,
          chunkSizeBytes: 2 * 1024 * 1024,
        ),
      );
      log.clear();

      nextResult = 5;
      await cache.createSessionWithOptions(
        'k',
        'https://cdn.example.com/v.mp4',
        VideoDownloadMode.progressive.value,
        CacheStrategy.cacheFirst,
        const StreamingSessionOptions(
          videoStorageMode: VideoShape.chunk,
          videoEvictionMode: VideoShape.chunk,
          chunkSizeBytes: 1024 * 1024,
        ),
      );

      final call = log.firstWhere(
        (c) => c.method == 'createSessionWithOptions',
      );
      expect(call.arguments['videoStorageMode'], 'chunk');
      expect(call.arguments['videoEvictionMode'], 'chunk');
      expect(call.arguments['chunkSizeBytes'], 1024 * 1024);
    });

    test('a session leaves an unset shape off the wire', () async {
      await initWithDefaults();
      nextResult = 5;
      await cache.createSessionWithOptions(
        'k',
        'https://cdn.example.com/v.mp4',
        VideoDownloadMode.progressive.value,
        CacheStrategy.cacheFirst,
        const StreamingSessionOptions(),
      );

      final call = log.firstWhere(
        (c) => c.method == 'createSessionWithOptions',
      );
      expect(call.arguments.containsKey('videoStorageMode'), isFalse);
      expect(call.arguments.containsKey('videoEvictionMode'), isFalse);
      expect(call.arguments.containsKey('chunkSizeBytes'), isFalse);
    });

    test('prefetchStream marshals the shape the same way', () async {
      await initWithDefaults();
      await cache.prefetchStream(
        'k',
        'https://cdn.example.com/v.mp4',
        const StreamingSessionOptions(videoEvictionMode: VideoShape.chunk),
      );

      final chosen = log.firstWhere((c) => c.method == 'prefetchStream');
      expect(chosen.arguments['videoEvictionMode'], 'chunk');
      expect(chosen.arguments.containsKey('videoStorageMode'), isFalse);

      log.clear();
      await cache.prefetchStream(
        'k2',
        'https://cdn.example.com/w.mp4',
        const StreamingSessionOptions(),
      );
      final unset = log.firstWhere((c) => c.method == 'prefetchStream');
      expect(unset.arguments.containsKey('videoEvictionMode'), isFalse);
    });

    test(
      'createVideoMemberStore carries the eviction mode and chunk unit',
      () async {
        await initWithDefaults();
        nextResult = 1;
        await cache.createVideoMemberStore(
          const VideoMemberStoreConfig(
            videoEvictionMode: VideoShape.chunk,
            chunkSizeBytes: 512 * 1024,
          ),
        );

        final call = log.firstWhere(
          (c) => c.method == 'createVideoMemberStore',
        );
        expect(call.arguments['videoEvictionMode'], 'chunk');
        expect(call.arguments['chunkSizeBytes'], 512 * 1024);

        log.clear();
        nextResult = 1;
        await cache.createVideoMemberStore(const VideoMemberStoreConfig());
        final unset = log.firstWhere(
          (c) => c.method == 'createVideoMemberStore',
        );
        expect(unset.arguments['videoEvictionMode'], isNull);
        expect(unset.arguments['chunkSizeBytes'], 0);
      },
    );
  });
}
