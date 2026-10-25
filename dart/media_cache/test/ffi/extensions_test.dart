import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/media_cache.dart';

import 'support.dart';

/// Objects in memory, as growable byte lists.
class MemoryStorage extends StorageAdapter {
  final objects = <String, List<int>>{};
  ExtensionHost? host;
  int disposed = 0;
  Object? failWrites;

  @override
  void attach(ExtensionHost host) => this.host = host;

  @override
  void dispose() => disposed++;

  @override
  Future<void> writeAt(String key, int offset, Uint8List data) async {
    if (failWrites != null) throw failWrites!;
    host?.log(LogLevel.info, 'memory_storage.write', {'key': key, 'bytes': data.length});
    final object = objects.putIfAbsent(key, () => []);
    if (object.length < offset + data.length) {
      object.addAll(List.filled(offset + data.length - object.length, 0));
    }
    object.setRange(offset, offset + data.length, data);
  }

  @override
  Future<Uint8List?> readAt(String key, int offset, int length) async {
    final object = objects[key];
    if (object == null || offset >= object.length) return null;
    final end = offset + length < object.length ? offset + length : object.length;
    return Uint8List.fromList(object.sublist(offset, end));
  }

  @override
  Future<void> remove(String key) async => objects.remove(key);

  @override
  Future<int?> size(String key) async => objects[key]?.length;
}

/// Never answers a read.
class SilentStorage extends MemoryStorage {
  @override
  Duration? get callTimeout => const Duration(milliseconds: 200);

  @override
  Future<Uint8List?> readAt(String key, int offset, int length) => Completer<Uint8List?>().future;
}

class MemoryIndex extends IndexAdapter {
  final records = <String, String>{};
  String? meta;

  @override
  Future<String?> getEntry(String key) async => records[key];

  @override
  Future<void> putEntry(String key, String record) async => records[key] = record;

  @override
  Future<void> removeEntry(String key) async => records.remove(key);

  @override
  Future<Map<String, String>> entries() async => Map.of(records);

  @override
  Future<String?> getMeta() async => meta;

  @override
  Future<void> putMeta(String json) async => meta = json;
}

/// Evicts the alphabetically last key first.
class LastKeyFirst extends EvictionPolicy {
  final seen = <List<String>>[];

  @override
  Future<List<String>> evictionCandidates(List<PolicyEntry> entries, int count) async {
    final keys = entries.map((e) => e.key).toList()..sort();
    seen.add(keys);
    return keys.reversed.take(count).toList();
  }
}

class RecordingPlugin extends CachePlugin {
  RecordingPlugin(this.hooks);

  @override
  final Set<CachePluginHook> hooks;
  final calls = <String>[];
  String? fallbackKey;
  Uint8List? readBody;

  @override
  Future<void> requestWillStart(PluginContext context) async {
    calls.add('start ${context.url}');
    if (context.url.contains('forbidden')) {
      throw const ExtensionError('not on this network', code: ErrorCodes.pluginError);
    }
  }

  @override
  Future<String?> cacheKeyWillResolve(PluginContext context, String key) async =>
      key.startsWith('alias:') ? key.substring('alias:'.length) : null;

  @override
  Future<void> cacheWillRead(PluginContext context, String? filePath) async {
    calls.add('read ${context.cacheKey} ${context.size}');
    readBody = await context.readRange(0, context.size!);
  }

  @override
  Future<bool> cacheWillEvict(PluginContext context, String key) async => !key.startsWith('keep:');

  @override
  Future<String?> handlerDidError(PluginContext context, String error) async => fallbackKey;
}

class CannedTransport extends HttpTransport {
  CannedTransport(this.body);

  final String body;
  final requests = <HttpTransportRequest>[];

  @override
  void start(HttpTransportRequest request, HttpExchange exchange) async {
    requests.add(request);
    exchange.headers(200, [('content-type', 'text/plain'), ('content-length', '${body.length}')]);
    final bytes = utf8.encode(body);
    final half = bytes.length ~/ 2;
    await exchange.body(Uint8List.fromList(bytes.sublist(0, half)));
    await exchange.body(Uint8List.fromList(bytes.sublist(half)));
    await exchange.complete();
  }
}

void main() {
  group('Dart extensions', skip: needsCore, () {
    late Directory dir;

    setUp(() => dir = tempCacheDir(addTearDown));

    Future<MediaCache> open(CacheConfig Function(String basePath) config) async {
      final cache = await MediaCache.create(config(dir.path));
      addTearDown(cache.dispose);
      return cache;
    }

    test('a storage adapter holds the bytes, and logs through the cache', () async {
      final storage = MemoryStorage();
      final records = <String>[];
      final cache = await open((path) => CacheConfig(
            basePath: path,
            storageAdapter: storage,
            logLevel: LogLevel.info,
            logger: (level, event, context) => records.add(event),
          ));

      await cache.put(null, Uint8List.fromList(utf8.encode('stored in dart')),
          options: const PutOptions(cacheKey: 'k'));
      expect(utf8.decode(storage.objects['k']!), 'stored in dart');

      final media = await cache.get('k', options: const GetOptions(cacheKey: 'k', strategy: CacheStrategy.cacheOnly));
      expect(await media!.text(), 'stored in dart');
      expect(await cache.readBlocking('k', 7, 11), utf8.encode('in d'));

      await cache.invalidate('k');
      expect(storage.objects, isEmpty);

      await cache.dispose();
      expect(storage.disposed, 1);
      expect(records, contains('memory_storage.write'));
    });

    test('a file the adapter cannot adopt is written through it instead', () async {
      final storage = MemoryStorage();
      final cache = await open((path) => CacheConfig(basePath: path, storageAdapter: storage));
      final source = File('${dir.path}/source.bin')..writeAsBytesSync([1, 2, 3, 4]);

      await cache.putFromPath(null, source.path, options: const PutOptions(cacheKey: 'file'));
      expect(storage.objects['file'], [1, 2, 3, 4]);
    });

    test('a thrown ExtensionError reaches the caller with its code', () async {
      final storage = MemoryStorage()..failWrites = const ExtensionError('disk full', code: ErrorCodes.storageError);
      final cache = await open((path) => CacheConfig(basePath: path, storageAdapter: storage));

      await expectLater(
        cache.put(null, Uint8List.fromList([1]), options: const PutOptions(cacheKey: 'k')),
        throwsA(isA<StateError>().having((e) => e.message, 'message',
            allOf(contains('disk full'), contains(ErrorCodes.storageError)))),
      );
    });

    test('a method that never answers times out', () async {
      final records = <String>[];
      final cache = await open((path) => CacheConfig(
            basePath: path,
            storageAdapter: SilentStorage(),
            logger: (level, event, context) => records.add(event),
          ));
      await cache.put(null, Uint8List.fromList([1, 2, 3]), options: const PutOptions(cacheKey: 'k'));
      final media = await cache.get('k', options: const GetOptions(cacheKey: 'k', strategy: CacheStrategy.cacheOnly));

      final started = DateTime.now();
      await expectLater(media!.data(), throwsA(isA<MediaCacheException>()));
      expect(DateTime.now().difference(started), lessThan(const Duration(seconds: 10)));
      await pumpEventQueue();
      expect(records, contains(LogEvents.extensionCallTimedOut));
    });

    test('an index adapter carries entries from one cache to the next', () async {
      final storage = MemoryStorage();
      final index = MemoryIndex();
      CacheConfig config(String path) =>
          CacheConfig(basePath: path, storageAdapter: storage, indexAdapter: index);

      final first = await MediaCache.create(config(dir.path));
      await first.put(null, Uint8List.fromList(utf8.encode('kept')),
          options: const PutOptions(cacheKey: 'k', tags: ['x']));
      await first.dispose();
      expect(index.records.keys, contains('k'));

      final second = await open(config);
      expect((await second.getEntry('k'))?.tags, ['x']);
      final media = await second.get('k', options: const GetOptions(cacheKey: 'k', strategy: CacheStrategy.cacheOnly));
      expect(await media!.text(), 'kept');
    });

    test('an eviction policy picks what goes', () async {
      final policy = LastKeyFirst();
      final cache = await open((path) => CacheConfig(basePath: path, maxSizeBytes: 25, evictionPolicy: policy));

      for (final key in ['a', 'b', 'c']) {
        await cache.put(null, Uint8List(10), options: PutOptions(cacheKey: key));
      }

      expect(policy.seen, isNotEmpty);
      expect(await cache.has('c'), isFalse);
      expect(await cache.has('a'), isTrue);
    });

    test('plugin hooks see, rename, refuse and answer requests', () async {
      final plugin = RecordingPlugin({
        CachePluginHook.requestWillStart,
        CachePluginHook.cacheKeyWillResolve,
        CachePluginHook.cacheWillRead,
        CachePluginHook.handlerDidError,
      });
      final storage = MemoryStorage();
      final cache = await open((path) => CacheConfig(basePath: path, storageAdapter: storage, plugins: [plugin]));
      await cache.put(null, Uint8List.fromList(utf8.encode('body')), options: const PutOptions(cacheKey: 'real'));

      final renamed = await cache.get('https://example.test/a',
          options: const GetOptions(cacheKey: 'alias:real', strategy: CacheStrategy.cacheOnly));
      expect(await renamed!.text(), 'body');
      expect(plugin.calls, ['start https://example.test/a', 'read real 4']);
      expect(utf8.decode(plugin.readBody!), 'body');

      await expectLater(
        cache.get('https://example.test/forbidden', options: const GetOptions(strategy: CacheStrategy.cacheOnly)),
        throwsA(isA<MediaCacheException>().having((e) => e.code, 'code', ErrorCodes.pluginError)),
      );

      plugin.fallbackKey = 'real';
      final fallback = await cache.get('https://example.test/missing',
          options: const GetOptions(strategy: CacheStrategy.cacheOnly));
      expect(fallback!.fromFallback, isTrue);
    });

    test('a plugin can veto an eviction', () async {
      final plugin = RecordingPlugin({CachePluginHook.cacheWillEvict});
      final cache = await open((path) => CacheConfig(
            basePath: path,
            maxSizeBytes: 25,
            evictionPolicy: LastKeyFirst(),
            plugins: [plugin],
          ));

      for (final key in ['a', 'keep:z', 'b']) {
        await cache.put(null, Uint8List(10), options: PutOptions(cacheKey: key));
      }
      expect(await cache.has('keep:z'), isTrue);
      expect((await cache.stats()).entryCount, 2);
    });

    test('a transport serves the network', () async {
      final transport = CannedTransport('from a dart transport');
      final cache = await open((path) => CacheConfig(basePath: path, http: transport));

      final media = await cache.get('https://example.test/file.txt');
      expect(await media!.text(), 'from a dart transport');
      expect(transport.requests.single.url, 'https://example.test/file.txt');
      expect(transport.requests.single.method, 'GET');

      final again = await cache.get('https://example.test/file.txt');
      expect(again!.fromCache, isTrue);
      expect(transport.requests, hasLength(1));
    });
  });
}
