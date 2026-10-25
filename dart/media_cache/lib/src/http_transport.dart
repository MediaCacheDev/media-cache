import 'dart:typed_data';

import 'log_vocabulary.dart';

/// What the core offers an [HttpTransport], from [HttpTransport.attach] until
/// the transport is disposed.
abstract interface class TransportHost {
  /// Whether a record at [level] would reach the process-wide native sink.
  bool logEnabled(LogLevel level);

  /// Logs to the process-wide native sink. A transport can serve several
  /// caches, so its records carry no cacheId and skip each cache's logger.
  /// Prefix [event] with the transport's name. Values must be strings,
  /// numbers or booleans; anything else is logged as its `toString()`.
  void log(LogLevel level, String event, [Map<String, Object?> fields = const {}]);
}

/// A request an [HttpTransport] is asked to make.
class HttpTransportRequest {
  const HttpTransportRequest({
    required this.url,
    required this.method,
    required this.headers,
    this.connectTimeout,
    this.stallTimeout,
  });

  final String url;

  /// `GET`, `HEAD`, ...
  final String method;

  /// In order; a name may repeat.
  final List<(String, String)> headers;

  /// TCP and TLS handshake. Null for the transport's default.
  final Duration? connectTimeout;

  /// No bytes received for this long. Null for the transport's default.
  final Duration? stallTimeout;
}

/// The response side of one request, fed as it arrives: [headers] once, then
/// [body] chunks in order, then exactly one [complete].
abstract interface class HttpExchange {
  /// The status and headers, once, before any body. A name may repeat.
  void headers(int status, List<(String, String)> headers);

  /// The next chunk of body. False means stop: the request was cancelled or
  /// abandoned, so [complete] it (any error will do) and send nothing more.
  Future<bool> body(Uint8List chunk);

  /// Ends the exchange. [error] is null when the response arrived whole -
  /// whatever its status - and otherwise says why the transfer failed; the
  /// core retries such failures as transport errors.
  Future<void> complete([String? error]);
}

/// The client a cache fetches with, in place of the platform's. Desktop only:
/// Android and iOS fetch inside their platform plugins, and reject it.
///
/// [start] is called on the isolate that created the cache, while a core
/// thread waits for the exchange to finish. An exchange that sends nothing
/// for the request's connect plus stall timeout is abandoned: the fetch fails
/// as a timeout, [cancel] is called, and later calls on the exchange are
/// ignored. Answering the timeouts in [HttpTransportRequest] yourself gives a
/// better error sooner.
abstract class HttpTransport {
  /// Called once per cache the transport is used by, before any request.
  void attach(TransportHost host) {}

  /// Called when the last cache using the transport lets go of it.
  void dispose() {}

  /// Begins the request.
  void start(HttpTransportRequest request, HttpExchange exchange);

  /// Stops every request in flight for [url]: complete them, with an error.
  /// Without it, cancellation reaches a request only through
  /// [HttpExchange.body] returning false.
  void cancel(String url) {}
}
