import 'dart:convert';
import 'dart:io';
import 'dart:typed_data';

import 'package:flutter_test/flutter_test.dart';
import 'package:media_cache/media_cache.dart';

import 'support.dart';

class CannedTransport extends HttpTransport {
  CannedTransport(this.body);

  final String body;
  final requests = <HttpTransportRequest>[];
  TransportHost? host;
  var disposed = 0;

  @override
  void attach(TransportHost host) => this.host = host;

  @override
  void dispose() => disposed++;

  @override
  void start(HttpTransportRequest request, HttpExchange exchange) async {
    requests.add(request);
    host?.log(LogLevel.info, 'canned_transport.start', {'url': request.url});
    exchange.headers(200, [('content-type', 'text/plain'), ('content-length', '${body.length}')]);
    final bytes = utf8.encode(body);
    final half = bytes.length ~/ 2;
    await exchange.body(Uint8List.fromList(bytes.sublist(0, half)));
    await exchange.body(Uint8List.fromList(bytes.sublist(half)));
    await exchange.complete();
  }
}

void main() {
  group('Dart HTTP transport', skip: needsCore, () {
    late Directory dir;

    setUp(() => dir = tempCacheDir(addTearDown));

    test('serves the network, in chunks', () async {
      final transport = CannedTransport('from a dart transport');
      final cache = await MediaCache.create(CacheConfig(basePath: dir.path, http: transport));
      addTearDown(cache.dispose);

      final media = await cache.get('https://example.test/file.txt');
      expect(await media!.text(), 'from a dart transport');
      expect(transport.requests.single.url, 'https://example.test/file.txt');
      expect(transport.requests.single.method, 'GET');

      final again = await cache.get('https://example.test/file.txt');
      expect(again!.fromCache, isTrue);
      expect(transport.requests, hasLength(1));
    });

    test('is attached once, and disposed with the last cache using it', () async {
      final transport = CannedTransport('shared');
      final first = await MediaCache.create(CacheConfig(basePath: '${dir.path}/a', http: transport));
      final second = await MediaCache.create(CacheConfig(basePath: '${dir.path}/b', http: transport));
      await pumpEventQueue();
      expect(transport.host, isNotNull);

      await first.dispose();
      await pumpEventQueue();
      expect(transport.disposed, 0);

      await second.dispose();
      await pumpEventQueue();
      expect(transport.disposed, 1);
    });
  });
}
