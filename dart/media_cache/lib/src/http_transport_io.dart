import 'dart:convert';
import 'dart:ffi';
import 'dart:typed_data';

import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'ffi_worker.dart';
import 'http_transport.dart';
import 'log_vocabulary.dart';

// A Dart [HttpTransport] as an `mc_http_transport_t` (`mediacache_ext.h`).
//
// The vtable points at `NativeCallable.listener`s: the core calls them from
// its own threads and each call is queued to this isolate. One set of
// callables serves every transport; `self` is an id into [_slots].
//
// Two rules keep that from deadlocking. This isolate must never block in a
// cache call - a core thread may be waiting on an exchange this isolate
// feeds - so the cache's own calls run on workers (`offload`). And the
// exchange's calls back into the core run on workers of their own
// (`offloadForExtension`).

// ── C layouts ───────────────────────────────────────────────────────────────

final class McHeader extends Struct {
  external McStr name;
  external McStr value;
}

final class McHttpRequest extends Struct {
  external McStr url;
  external McStr method;
  external Pointer<McHeader> headers;
  @Size()
  external int headerCount;
  @Int64()
  external int connectTimeoutMs;
  @Int64()
  external int stallTimeoutMs;
}

typedef _DestroyFn = Void Function(Pointer<Void> self);
typedef _AttachFn = Void Function(Pointer<Void> self, Pointer<Void> host);
typedef _StartFn = Void Function(
    Pointer<Void> self, Pointer<McHttpRequest> request, Pointer<Void> exchange);
typedef _CancelFn = Void Function(Pointer<Void> self, McStr url);

typedef _Fn<T extends Function> = Pointer<NativeFunction<T>>;

final class McHttpTransportVtable extends Struct {
  @Size()
  external int structSize;
  @Uint32()
  external int flags;
  @Int64()
  external int callTimeoutMs;
  external _Fn<_DestroyFn> destroy;
  external _Fn<_AttachFn> attach;
  external _Fn<_StartFn> start;
  external _Fn<_CancelFn> cancel;
}

// ── Symbols ─────────────────────────────────────────────────────────────────

/// The transport half of the C extension API. Looked up separately from
/// [MediaCacheBindings] so a core that predates it still loads.
final class TransportBindings {
  TransportBindings(DynamicLibrary lib)
      : logEnabled = lib.lookupFunction<Int Function(Pointer<Void>, Int), int Function(Pointer<Void>, int)>(
            'mc_ext_log_enabled'),
        log = lib.lookupFunction<Void Function(Pointer<Void>, Int, Pointer<Utf8>, Pointer<McLogField>, Int),
            void Function(Pointer<Void>, int, Pointer<Utf8>, Pointer<McLogField>, int)>('mc_ext_log'),
        transportWrap = lib.lookupFunction<Pointer<Void> Function(Pointer<McHttpTransportVtable>, Pointer<Void>),
            Pointer<Void> Function(Pointer<McHttpTransportVtable>, Pointer<Void>)>('mc_http_transport_wrap'),
        transportRelease = lib.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>(
            'mc_http_transport_release'),
        httpHeaders = lib.lookupFunction<Void Function(Pointer<Void>, Int, Pointer<McHeader>, Size),
            void Function(Pointer<Void>, int, Pointer<McHeader>, int)>('mc_http_headers'),
        httpBody = lib.lookupFunction<Int Function(Pointer<Void>, Pointer<Uint8>, Size),
            int Function(Pointer<Void>, Pointer<Uint8>, int)>('mc_http_body'),
        httpComplete = lib.lookupFunction<Void Function(Pointer<Void>, Pointer<Utf8>),
            void Function(Pointer<Void>, Pointer<Utf8>)>('mc_http_complete');

  final int Function(Pointer<Void>, int) logEnabled;
  final void Function(Pointer<Void>, int, Pointer<Utf8>, Pointer<McLogField>, int) log;
  final Pointer<Void> Function(Pointer<McHttpTransportVtable>, Pointer<Void>) transportWrap;
  final void Function(Pointer<Void>) transportRelease;
  final void Function(Pointer<Void>, int, Pointer<McHeader>, int) httpHeaders;
  final int Function(Pointer<Void>, Pointer<Uint8>, int) httpBody;
  final void Function(Pointer<Void>, Pointer<Utf8>) httpComplete;
}

TransportBindings get _x => _isolateTransportBindings ??= _loadTransportBindings();
TransportBindings? _isolateTransportBindings;

TransportBindings _loadTransportBindings() {
  try {
    return TransportBindings(mediaCacheBindings.library);
  } on ArgumentError {
    throw UnsupportedError(
        'A Dart HttpTransport needs a libmediacache with the C transport API (mediacache_ext.h)');
  }
}

// ── Strings ─────────────────────────────────────────────────────────────────

String _read(McStr s) =>
    s.len == 0 || s.ptr == nullptr ? '' : utf8.decode(s.ptr.cast<Uint8>().asTypedList(s.len));

McStr _str(Arena arena, String value) {
  final bytes = utf8.encode(value);
  final buf = arena<Uint8>(bytes.isEmpty ? 1 : bytes.length);
  buf.asTypedList(bytes.length).setAll(0, bytes);
  final str = arena<McStr>();
  str.ref
    ..ptr = buf.cast()
    ..len = bytes.length;
  return str.ref;
}

// ── Instances ───────────────────────────────────────────────────────────────

/// One wrapped transport. A transport passed to several caches has one per
/// cache.
final class _Slot implements TransportHost {
  _Slot(this.transport);

  final HttpTransport transport;
  Pointer<Void> _host = nullptr;
  bool _detached = false;

  /// The cache is going away: the host pointer is about to be freed, before
  /// `destroy` can reach this isolate to say so.
  void detach() => _detached = true;

  Pointer<Void>? get _liveHost => _detached || _host == nullptr ? null : _host;

  @override
  bool logEnabled(LogLevel level) {
    final host = _liveHost;
    return host != null && _x.logEnabled(host, level.value) != 0;
  }

  @override
  void log(LogLevel level, String event, [Map<String, Object?> fields = const {}]) {
    final host = _liveHost;
    if (host == null) return;
    using((arena) {
      final entries = fields.entries.where((e) => e.value != null).toList();
      final out = arena<McLogField>(entries.isEmpty ? 1 : entries.length);
      for (var i = 0; i < entries.length; i++) {
        final field = out[i];
        final value = entries[i].value;
        field.key = entries[i].key.toNativeUtf8(allocator: arena);
        switch (value) {
          case final bool b:
            field.type = McFieldType.boolean;
            field.i = b ? 1 : 0;
          case final int n:
            field.type = McFieldType.i64;
            field.i = n;
          case final double d:
            field.type = McFieldType.f64;
            field.d = d;
          default:
            field.type = McFieldType.str;
            field.s = value.toString().toNativeUtf8(allocator: arena);
        }
      }
      _x.log(host, level.value, event.toNativeUtf8(allocator: arena), out, entries.length);
    });
  }
}

final _slots = <int, _Slot>{};
var _nextSlot = 1;

void _destroy(Pointer<Void> self) {
  final slot = _slots.remove(self.address);
  if (slot == null) return;
  slot.detach();
  if (!_slots.values.any((other) => identical(other.transport, slot.transport))) {
    slot.transport.dispose();
  }
}

void _attach(Pointer<Void> self, Pointer<Void> host) {
  final slot = _slots[self.address];
  if (slot == null) return;
  slot._host = host;
  slot.transport.attach(slot);
}

/// A listener that keeps nothing alive: an idle cache must not stop its
/// isolate from exiting.
NativeCallable<T> _idle<T extends Function>(NativeCallable<T> callable) =>
    callable..keepIsolateAlive = false;

// ── Exchanges ───────────────────────────────────────────────────────────────

final class _Exchange implements HttpExchange {
  _Exchange(this._exchange);

  final Pointer<Void> _exchange;
  Future<void> _tail = Future.value();
  bool _completed = false;
  bool _stopped = false;

  /// Hands [job] to a worker after everything sent before it: the core takes
  /// the response in order, and a chunk is written to storage on the thread
  /// that sends it.
  Future<R> _send<A, R>(R Function(A) job, A argument) {
    final sent = _tail.then((_) => offloadForExtension(job, argument));
    _tail = sent.then((_) {}, onError: (_) {});
    return sent;
  }

  @override
  void headers(int status, List<(String, String)> headers) {
    if (_completed) return;
    _send(_nativeHeaders, (_exchange, status, headers));
  }

  @override
  Future<bool> body(Uint8List chunk) async {
    if (_completed || _stopped) return false;
    if (chunk.isEmpty) return true;
    final more = await _send(_nativeBody, (_exchange, chunk));
    if (!more) _stopped = true;
    return more;
  }

  @override
  Future<void> complete([String? error]) {
    if (_completed) return _tail;
    _completed = true;
    return _send(_nativeComplete, (_exchange, error));
  }
}

void _nativeHeaders((Pointer<Void>, int, List<(String, String)>) a) {
  final (exchange, status, headers) = a;
  using((arena) {
    final out = arena<McHeader>(headers.isEmpty ? 1 : headers.length);
    for (var i = 0; i < headers.length; i++) {
      out[i].name = _str(arena, headers[i].$1);
      out[i].value = _str(arena, headers[i].$2);
    }
    _x.httpHeaders(exchange, status, out, headers.length);
  });
}

bool _nativeBody((Pointer<Void>, Uint8List) a) {
  final (exchange, chunk) = a;
  final buf = calloc<Uint8>(chunk.length);
  try {
    buf.asTypedList(chunk.length).setAll(0, chunk);
    return _x.httpBody(exchange, buf, chunk.length) == 0;
  } finally {
    calloc.free(buf);
  }
}

void _nativeComplete((Pointer<Void>, String?) a) {
  final (exchange, error) = a;
  using((arena) => _x.httpComplete(exchange, error?.toNativeUtf8(allocator: arena) ?? nullptr));
}

Duration? _millis(int ms) => ms <= 0 ? null : Duration(milliseconds: ms);

final class _Callables {
  final destroy = _idle(NativeCallable<_DestroyFn>.listener(_destroy));
  final attach = _idle(NativeCallable<_AttachFn>.listener(_attach));
  final start =
      _idle(NativeCallable<_StartFn>.listener((Pointer<Void> self, Pointer<McHttpRequest> request, Pointer<Void> exchange) {
    final r = request.ref;
    final copy = HttpTransportRequest(
      url: _read(r.url),
      method: _read(r.method),
      headers: [for (var i = 0; i < r.headerCount; i++) (_read(r.headers[i].name), _read(r.headers[i].value))],
      connectTimeout: _millis(r.connectTimeoutMs),
      stallTimeout: _millis(r.stallTimeoutMs),
    );
    final ex = _Exchange(exchange);
    final slot = _slots[self.address];
    if (slot == null) {
      ex.complete('transport ${self.address} is gone');
      return;
    }
    try {
      slot.transport.start(copy, ex);
    } catch (error) {
      ex.complete(error.toString());
    }
  }));
  final cancel = _idle(NativeCallable<_CancelFn>.listener((Pointer<Void> self, McStr url) {
    final u = _read(url);
    _slots[self.address]?.transport.cancel(u);
  }));
}

_Callables? _callables;

// ── Wrapping ────────────────────────────────────────────────────────────────

/// A Dart [HttpTransport] wrapped into an `mc_http_transport_t` for
/// `mc_config_t.http`.
final class WrappedTransport {
  WrappedTransport._(this._id, this.handle);

  final int _id;

  /// The reference wrapping made, until [created] releases it.
  Pointer<Void> handle;

  static WrappedTransport of(HttpTransport transport) {
    final c = _callables ??= _Callables();
    final id = _nextSlot++;
    _slots[id] = _Slot(transport);
    final v = calloc<McHttpTransportVtable>();
    final Pointer<Void> handle;
    try {
      v.ref
        ..structSize = sizeOf<McHttpTransportVtable>()
        ..flags = 0
        ..callTimeoutMs = 0
        ..destroy = c.destroy.nativeFunction
        ..attach = c.attach.nativeFunction
        ..start = c.start.nativeFunction
        ..cancel = c.cancel.nativeFunction;
      handle = _x.transportWrap(v, Pointer.fromAddress(id));
    } catch (_) {
      _slots.remove(id);
      rethrow;
    } finally {
      calloc.free(v);
    }
    if (handle == nullptr) {
      _slots.remove(id);
      throw ArgumentError.value(transport, 'http', 'rejected by the core');
    }
    return WrappedTransport._(id, handle);
  }

  /// `mc_create` has taken its own reference, success or not.
  void created() {
    if (handle != nullptr) _x.transportRelease(handle);
    handle = nullptr;
  }

  /// Stops host services for good, before the cache that provides them is
  /// destroyed.
  void detach() => _slots[_id]?.detach();
}
