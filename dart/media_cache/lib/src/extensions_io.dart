import 'dart:async';
import 'dart:convert';
import 'dart:ffi';
import 'dart:typed_data';

import 'package:ffi/ffi.dart';

import 'bindings.dart';
import 'extensions.dart';
import 'ffi_worker.dart';
import 'log_vocabulary.dart';
import 'types.dart';

// Dart extensions over the C extension API (`mediacache_ext.h`).
//
// Every vtable points at `NativeCallable.listener`s: the core calls them from
// its own threads and each call is queued to this isolate. All but the
// transport's set MC_EXT_DEFERS, so the Dart method's future completes the
// `mc_call_t`; a transport answers through its exchange instead. One set of
// callables per kind serves every instance; `self` is an id into [_slots].
//
// Two rules keep that from deadlocking. This isolate must never block in a
// cache call - the core may be holding a lock while it waits for an answer
// here - so the cache's own calls run on workers (`offload`). And what an
// extension calls back into the core while one of its methods is pending
// runs on workers of its own (`offloadForExtension`).

const _extDefers = 0x1;
const _callOk = 0;
const _callNotFound = 1;
const _callUnsupported = 3;
const _indexCapGranularChunks = 0x1;
const _indexCapQuery = 0x2;

// ── C layouts ───────────────────────────────────────────────────────────────

final class McIndexQuery extends Struct {
  external McStr orderBy;
  @Int()
  external int ascending;
  external McStr paramsJson;
}

final class McIndexFilters extends Struct {
  @Int()
  external int excludePinned;
  @Int()
  external int notExpired;
}

final class McPolicyEntry extends Struct {
  external McStr key;
  external McStr url;
  external McStr parentKey;
  external Pointer<McStr> tags;
  @Size()
  external int tagCount;
  @Int64()
  external int totalSize;
  @Int64()
  external int cachedBytes;
  @Int64()
  external int createdAt;
  @Int64()
  external int lastAccessedAt;
  @Int64()
  external int expiresAt;
  @Int64()
  external int accessCount;
  @Double()
  external double score;
  @Int()
  external int pinned;
  @Int()
  external int complete;
  @Int()
  external int stale;
}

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
typedef _CallFn = Void Function(Pointer<Void> self, Pointer<Void> call);
typedef _StrCallFn = Void Function(Pointer<Void> self, McStr a, Pointer<Void> call);
typedef _StrStrCallFn = Void Function(Pointer<Void> self, McStr a, McStr b, Pointer<Void> call);
typedef _BytesFn = Void Function(
    Pointer<Void> self, McStr key, Int64 offset, Pointer<Uint8> data, Size len, Pointer<Void> call);
typedef _InstallFileFn = Void Function(
    Pointer<Void> self, McStr key, McStr source, Int move, Pointer<Void> call);
typedef _ReplaceAllFn = Void Function(
    Pointer<Void> self, Pointer<McStr> keys, Pointer<McStr> records, Size count, Pointer<Void> call);
typedef _FollowsFn = Void Function(Pointer<Void> self, Int follows);
typedef _PutChunkFn = Void Function(
    Pointer<Void> self, McStr parent, McStr chunkId, McStr record, Pointer<Void> call);
typedef _IndexCandidatesFn = Void Function(
    Pointer<Void> self, McIndexQuery query, Int count, McIndexFilters filters, Pointer<Void> call);
typedef _PolicyCandidatesFn = Void Function(Pointer<Void> self,
    Pointer<Pointer<McPolicyEntry>> entries, Size entryCount, Int count, Pointer<Void> call);
typedef _CtxCallFn = Void Function(Pointer<Void> self, Pointer<Void> ctx, Pointer<Void> call);
typedef _CtxStrCallFn = Void Function(
    Pointer<Void> self, Pointer<Void> ctx, McStr value, Pointer<Void> call);
typedef _StartFn = Void Function(
    Pointer<Void> self, Pointer<McHttpRequest> request, Pointer<Void> exchange);
typedef _CancelFn = Void Function(Pointer<Void> self, McStr url);

typedef _Fn<T extends Function> = Pointer<NativeFunction<T>>;

final class McStorageAdapterVtable extends Struct {
  @Size()
  external int structSize;
  @Uint32()
  external int flags;
  @Int64()
  external int callTimeoutMs;
  external _Fn<_DestroyFn> destroy;
  external _Fn<_AttachFn> attach;
  external _Fn<_BytesFn> writeAt;
  external _Fn<_BytesFn> readAt;
  external _Fn<_StrCallFn> remove;
  external _Fn<_StrCallFn> size;
  external _Fn<_CallFn> totalBytes;
  external _Fn<_StrCallFn> filePath;
  external _Fn<_InstallFileFn> installFile;
}

final class McIndexAdapterVtable extends Struct {
  @Size()
  external int structSize;
  @Uint32()
  external int flags;
  @Int64()
  external int callTimeoutMs;
  external _Fn<_DestroyFn> destroy;
  external _Fn<_AttachFn> attach;
  @Uint32()
  external int caps;
  external _Fn<_StrCallFn> getEntry;
  external _Fn<_StrStrCallFn> putEntry;
  external _Fn<_StrCallFn> removeEntry;
  external _Fn<_CallFn> iterate;
  external _Fn<_CallFn> getMeta;
  external _Fn<_StrCallFn> putMeta;
  external _Fn<_ReplaceAllFn> replaceAll;
  external _Fn<_FollowsFn> setFollowsExternalWrites;
  external _Fn<_PutChunkFn> putChunk;
  external _Fn<_StrStrCallFn> removeChunk;
  external _Fn<_StrCallFn> removeChunks;
  external _Fn<_CallFn> iterateChunks;
  external _Fn<_IndexCandidatesFn> evictionCandidates;
}

final class McEvictionPolicyVtable extends Struct {
  @Size()
  external int structSize;
  @Uint32()
  external int flags;
  @Int64()
  external int callTimeoutMs;
  external _Fn<_DestroyFn> destroy;
  external _Fn<_AttachFn> attach;
  external _Fn<_PolicyCandidatesFn> evictionCandidates;
  external Pointer<Void> onAccess;
  external _Fn<_CallFn> queryDescriptor;
}

final class McCachePluginVtable extends Struct {
  @Size()
  external int structSize;
  @Uint32()
  external int flags;
  @Int64()
  external int callTimeoutMs;
  external _Fn<_DestroyFn> destroy;
  external _Fn<_AttachFn> attach;
  external _Fn<_CtxCallFn> requestWillStart;
  external _Fn<_CtxStrCallFn> cacheKeyWillResolve;
  external _Fn<_CtxStrCallFn> cacheWillRead;
  external _Fn<_CtxStrCallFn> cacheWillWrite;
  external _Fn<_CtxStrCallFn> cacheWillEvict;
  external _Fn<_CtxStrCallFn> handlerDidError;
}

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

/// The extension half of the C API. Looked up separately from
/// [MediaCacheBindings] so a core that predates it still loads.
final class ExtensionBindings {
  ExtensionBindings(DynamicLibrary lib)
      : callSetInt = lib.lookupFunction<Void Function(Pointer<Void>, Int64), void Function(Pointer<Void>, int)>(
            'mc_call_set_int'),
        callSetBytes = lib.lookupFunction<Void Function(Pointer<Void>, Pointer<Uint8>, Size),
            void Function(Pointer<Void>, Pointer<Uint8>, int)>('mc_call_set_bytes'),
        callPushStr = lib.lookupFunction<Void Function(Pointer<Void>, McStr), void Function(Pointer<Void>, McStr)>(
            'mc_call_push_str'),
        callPushPair = lib.lookupFunction<Void Function(Pointer<Void>, McStr, McStr),
            void Function(Pointer<Void>, McStr, McStr)>('mc_call_push_pair'),
        callPushTriple = lib.lookupFunction<Void Function(Pointer<Void>, McStr, McStr, McStr),
            void Function(Pointer<Void>, McStr, McStr, McStr)>('mc_call_push_triple'),
        callComplete = lib.lookupFunction<Void Function(Pointer<Void>, Int), void Function(Pointer<Void>, int)>(
            'mc_call_complete'),
        callFail = lib.lookupFunction<Void Function(Pointer<Void>, Pointer<Utf8>, Pointer<Utf8>),
            void Function(Pointer<Void>, Pointer<Utf8>, Pointer<Utf8>)>('mc_call_fail'),
        logEnabled = lib.lookupFunction<Int Function(Pointer<Void>, Int), int Function(Pointer<Void>, int)>(
            'mc_ext_log_enabled'),
        log = lib.lookupFunction<Void Function(Pointer<Void>, Int, Pointer<Utf8>, Pointer<McLogField>, Int),
            void Function(Pointer<Void>, int, Pointer<Utf8>, Pointer<McLogField>, int)>('mc_ext_log'),
        resolvePath = lib.lookupFunction<Int64 Function(Pointer<Void>, McStr, Pointer<Utf8>, Size),
            int Function(Pointer<Void>, McStr, Pointer<Utf8>, int)>('mc_ext_resolve_path'),
        storageWrap = lib.lookupFunction<Pointer<Void> Function(Pointer<McStorageAdapterVtable>, Pointer<Void>),
            Pointer<Void> Function(Pointer<McStorageAdapterVtable>, Pointer<Void>)>('mc_storage_adapter_wrap'),
        storageRelease = lib.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>(
            'mc_storage_adapter_release'),
        indexWrap = lib.lookupFunction<Pointer<Void> Function(Pointer<McIndexAdapterVtable>, Pointer<Void>),
            Pointer<Void> Function(Pointer<McIndexAdapterVtable>, Pointer<Void>)>('mc_index_adapter_wrap'),
        indexRelease = lib.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>(
            'mc_index_adapter_release'),
        policyWrap = lib.lookupFunction<Pointer<Void> Function(Pointer<McEvictionPolicyVtable>, Pointer<Void>),
            Pointer<Void> Function(Pointer<McEvictionPolicyVtable>, Pointer<Void>)>('mc_eviction_policy_wrap'),
        policyRelease = lib.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>(
            'mc_eviction_policy_release'),
        pluginWrap = lib.lookupFunction<Pointer<Void> Function(Pointer<McCachePluginVtable>, Pointer<Void>),
            Pointer<Void> Function(Pointer<McCachePluginVtable>, Pointer<Void>)>('mc_cache_plugin_wrap'),
        pluginRelease = lib.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>(
            'mc_cache_plugin_release'),
        transportWrap = lib.lookupFunction<Pointer<Void> Function(Pointer<McHttpTransportVtable>, Pointer<Void>),
            Pointer<Void> Function(Pointer<McHttpTransportVtable>, Pointer<Void>)>('mc_http_transport_wrap'),
        transportRelease = lib.lookupFunction<Void Function(Pointer<Void>), void Function(Pointer<Void>)>(
            'mc_http_transport_release'),
        ctxUrl = lib.lookupFunction<McStr Function(Pointer<Void>), McStr Function(Pointer<Void>)>(
            'mc_plugin_ctx_url'),
        ctxCacheKey = lib.lookupFunction<McStr Function(Pointer<Void>), McStr Function(Pointer<Void>)>(
            'mc_plugin_ctx_cache_key'),
        ctxSize = lib.lookupFunction<Int64 Function(Pointer<Void>), int Function(Pointer<Void>)>(
            'mc_plugin_ctx_size'),
        ctxReadRange = lib.lookupFunction<Int64 Function(Pointer<Void>, Int64, Int64, Pointer<Uint8>),
            int Function(Pointer<Void>, int, int, Pointer<Uint8>)>('mc_plugin_ctx_read_range'),
        httpHeaders = lib.lookupFunction<Void Function(Pointer<Void>, Int, Pointer<McHeader>, Size),
            void Function(Pointer<Void>, int, Pointer<McHeader>, int)>('mc_http_headers'),
        httpBody = lib.lookupFunction<Int Function(Pointer<Void>, Pointer<Uint8>, Size),
            int Function(Pointer<Void>, Pointer<Uint8>, int)>('mc_http_body'),
        httpComplete = lib.lookupFunction<Void Function(Pointer<Void>, Pointer<Utf8>),
            void Function(Pointer<Void>, Pointer<Utf8>)>('mc_http_complete');

  final void Function(Pointer<Void>, int) callSetInt;
  final void Function(Pointer<Void>, Pointer<Uint8>, int) callSetBytes;
  final void Function(Pointer<Void>, McStr) callPushStr;
  final void Function(Pointer<Void>, McStr, McStr) callPushPair;
  final void Function(Pointer<Void>, McStr, McStr, McStr) callPushTriple;
  final void Function(Pointer<Void>, int) callComplete;
  final void Function(Pointer<Void>, Pointer<Utf8>, Pointer<Utf8>) callFail;
  final int Function(Pointer<Void>, int) logEnabled;
  final void Function(Pointer<Void>, int, Pointer<Utf8>, Pointer<McLogField>, int) log;
  final int Function(Pointer<Void>, McStr, Pointer<Utf8>, int) resolvePath;
  final Pointer<Void> Function(Pointer<McStorageAdapterVtable>, Pointer<Void>) storageWrap;
  final void Function(Pointer<Void>) storageRelease;
  final Pointer<Void> Function(Pointer<McIndexAdapterVtable>, Pointer<Void>) indexWrap;
  final void Function(Pointer<Void>) indexRelease;
  final Pointer<Void> Function(Pointer<McEvictionPolicyVtable>, Pointer<Void>) policyWrap;
  final void Function(Pointer<Void>) policyRelease;
  final Pointer<Void> Function(Pointer<McCachePluginVtable>, Pointer<Void>) pluginWrap;
  final void Function(Pointer<Void>) pluginRelease;
  final Pointer<Void> Function(Pointer<McHttpTransportVtable>, Pointer<Void>) transportWrap;
  final void Function(Pointer<Void>) transportRelease;
  final McStr Function(Pointer<Void>) ctxUrl;
  final McStr Function(Pointer<Void>) ctxCacheKey;
  final int Function(Pointer<Void>) ctxSize;
  final int Function(Pointer<Void>, int, int, Pointer<Uint8>) ctxReadRange;
  final void Function(Pointer<Void>, int, Pointer<McHeader>, int) httpHeaders;
  final int Function(Pointer<Void>, Pointer<Uint8>, int) httpBody;
  final void Function(Pointer<Void>, Pointer<Utf8>) httpComplete;
}

ExtensionBindings get _x => _isolateExtensionBindings ??= _loadExtensionBindings();
ExtensionBindings? _isolateExtensionBindings;

ExtensionBindings _loadExtensionBindings() {
  try {
    return ExtensionBindings(mediaCacheBindings.library);
  } on ArgumentError {
    throw UnsupportedError(
        'Dart extensions need a libmediacache with the C extension API (mediacache_ext.h)');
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

void _setBytes(Pointer<Void> call, List<int> bytes) => using((arena) {
      final buf = arena<Uint8>(bytes.isEmpty ? 1 : bytes.length);
      buf.asTypedList(bytes.length).setAll(0, bytes);
      _x.callSetBytes(call, buf, bytes.length);
    });

void _setString(Pointer<Void> call, String value) => _setBytes(call, utf8.encode(value));

// ── Instances ───────────────────────────────────────────────────────────────

/// One wrapped instance. An object passed to several caches has one per cache.
final class _Slot implements ExtensionHost {
  _Slot(this.extension);

  final MediaCacheExtension extension;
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

  @override
  String? resolvePath(String key) {
    final host = _liveHost;
    if (host == null) return null;
    return using((arena) {
      final k = _str(arena, key);
      var capacity = 1024;
      while (true) {
        final buf = arena<Uint8>(capacity);
        final length = _x.resolvePath(host, k, buf.cast(), capacity);
        if (length < 0) return null;
        if (length < capacity) return buf.cast<Utf8>().toDartString(length: length);
        capacity = length + 1;
      }
    });
  }
}

final _slots = <int, _Slot>{};
var _nextSlot = 1;

_Slot _slotOf(Pointer<Void> self) =>
    _slots[self.address] ?? (throw StateError('extension ${self.address} is gone'));

T _instance<T extends MediaCacheExtension>(Pointer<Void> self) => _slotOf(self).extension as T;

void _destroy(Pointer<Void> self) {
  final slot = _slots.remove(self.address);
  if (slot == null) return;
  slot.detach();
  if (!_slots.values.any((other) => identical(other.extension, slot.extension))) {
    slot.extension.dispose();
  }
}

void _attach(Pointer<Void> self, Pointer<Void> host) {
  final slot = _slots[self.address];
  if (slot == null) return;
  slot._host = host;
  slot.extension.attach(slot);
}

int _timeoutMs(MediaCacheExtension extension) {
  final timeout = extension.callTimeout;
  if (timeout == null) return -1;
  return timeout.inMilliseconds < 1 ? 1 : timeout.inMilliseconds;
}

// ── Answering calls ─────────────────────────────────────────────────────────

/// Runs [method] and completes [call] with what [deliver] makes of its result:
/// [deliver] sets the call's result and returns its status.
void _answer<T>(Pointer<Void> call, FutureOr<T> Function() method,
    [int Function(Pointer<Void> call, T value)? deliver]) {
  Future.sync(method).then((value) {
    final int status;
    try {
      status = deliver == null ? _callOk : deliver(call, value);
    } catch (error) {
      _fail(call, error);
      return;
    }
    _x.callComplete(call, status);
  }, onError: (Object error) => _fail(call, error));
}

void _fail(Pointer<Void> call, Object error) {
  if (error is UnsupportedError) {
    _x.callComplete(call, _callUnsupported);
    return;
  }
  final (code, message) = switch (error) {
    ExtensionError(:final code, :final message) => (code, message),
    _ => (null, error.toString()),
  };
  using((arena) => _x.callFail(call, code?.toNativeUtf8(allocator: arena) ?? nullptr,
      message.toNativeUtf8(allocator: arena)));
}

int _stringOrNotFound(Pointer<Void> call, String? value) {
  if (value == null) return _callNotFound;
  _setString(call, value);
  return _callOk;
}

int _intOrNotFound(Pointer<Void> call, int? value) {
  if (value == null) return _callNotFound;
  _x.callSetInt(call, value);
  return _callOk;
}

int _pushKeys(Pointer<Void> call, List<String> keys) {
  using((arena) {
    for (final key in keys) {
      _x.callPushStr(call, _str(arena, key));
    }
  });
  return _callOk;
}

/// A listener that keeps nothing alive: an idle cache must not stop its
/// isolate from exiting.
NativeCallable<T> _idle<T extends Function>(NativeCallable<T> callable) =>
    callable..keepIsolateAlive = false;

// ── Storage adapters ────────────────────────────────────────────────────────

final class _StorageCallables {
  final destroy = _idle(NativeCallable<_DestroyFn>.listener(_destroy));
  final attach = _idle(NativeCallable<_AttachFn>.listener(_attach));
  final writeAt = _idle(NativeCallable<_BytesFn>.listener(
      (Pointer<Void> self, McStr key, int offset, Pointer<Uint8> data, int len, Pointer<Void> call) {
    final k = _read(key);
    final bytes = Uint8List.fromList(data.asTypedList(len));
    _answer(call, () => _instance<StorageAdapter>(self).writeAt(k, offset, bytes));
  }));
  final readAt = _idle(NativeCallable<_BytesFn>.listener(
      (Pointer<Void> self, McStr key, int offset, Pointer<Uint8> dst, int len, Pointer<Void> call) {
    final k = _read(key);
    _answer(call, () => _instance<StorageAdapter>(self).readAt(k, offset, len), (call, Uint8List? bytes) {
      if (bytes == null) return _callNotFound;
      if (bytes.length > len) {
        throw StateError('readAt returned ${bytes.length} bytes for a read of $len');
      }
      dst.asTypedList(bytes.length).setAll(0, bytes);
      _x.callSetInt(call, bytes.length);
      return _callOk;
    });
  }));
  final remove = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _answer(call, () => _instance<StorageAdapter>(self).remove(k));
  }));
  final size = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _answer(call, () => _instance<StorageAdapter>(self).size(k), _intOrNotFound);
  }));
  final filePath = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _answer(call, () => _instance<StorageAdapter>(self).filePath(k), _stringOrNotFound);
  }));
  final installFile = _idle(NativeCallable<_InstallFileFn>.listener(
      (Pointer<Void> self, McStr key, McStr source, int move, Pointer<Void> call) {
    final k = _read(key);
    final src = _read(source);
    _answer(call, () => _instance<StorageAdapter>(self).installFile(k, src, move: move != 0),
        (call, int size) {
      _x.callSetInt(call, size);
      return _callOk;
    });
  }));
}

_StorageCallables? _storageCallables;

// ── Index adapters ──────────────────────────────────────────────────────────

final class _IndexCallables {
  final destroy = _idle(NativeCallable<_DestroyFn>.listener(_destroy));
  final attach = _idle(NativeCallable<_AttachFn>.listener(_attach));
  final getEntry = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _answer(call, () => _instance<IndexAdapter>(self).getEntry(k), _stringOrNotFound);
  }));
  final putEntry =
      _idle(NativeCallable<_StrStrCallFn>.listener((Pointer<Void> self, McStr key, McStr record, Pointer<Void> call) {
    final k = _read(key);
    final r = _read(record);
    _answer(call, () => _instance<IndexAdapter>(self).putEntry(k, r));
  }));
  final removeEntry = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _answer(call, () => _instance<IndexAdapter>(self).removeEntry(k));
  }));
  final iterate = _idle(NativeCallable<_CallFn>.listener((Pointer<Void> self, Pointer<Void> call) {
    _answer(call, () => _instance<IndexAdapter>(self).entries(), (call, Map<String, String> records) {
      using((arena) {
        for (final MapEntry(:key, :value) in records.entries) {
          _x.callPushPair(call, _str(arena, key), _str(arena, value));
        }
      });
      return _callOk;
    });
  }));
  final getMeta = _idle(NativeCallable<_CallFn>.listener((Pointer<Void> self, Pointer<Void> call) {
    _answer(call, () => _instance<IndexAdapter>(self).getMeta(), _stringOrNotFound);
  }));
  final putMeta = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr json, Pointer<Void> call) {
    final j = _read(json);
    _answer(call, () => _instance<IndexAdapter>(self).putMeta(j));
  }));
  final replaceAll = _idle(NativeCallable<_ReplaceAllFn>.listener(
      (Pointer<Void> self, Pointer<McStr> keys, Pointer<McStr> records, int count, Pointer<Void> call) {
    final all = {for (var i = 0; i < count; i++) _read(keys[i]): _read(records[i])};
    _answer(call, () => _instance<IndexAdapter>(self).replaceAll(all));
  }));
  final setFollowsExternalWrites = _idle(NativeCallable<_FollowsFn>.listener((Pointer<Void> self, int follows) {
    (_slots[self.address]?.extension as IndexAdapter?)?.setFollowsExternalWrites(follows != 0);
  }));
  final putChunk = _idle(NativeCallable<_PutChunkFn>.listener(
      (Pointer<Void> self, McStr parent, McStr chunkId, McStr record, Pointer<Void> call) {
    final p = _read(parent);
    final c = _read(chunkId);
    final r = _read(record);
    _answer(call, () => _instance<IndexAdapter>(self).putChunk(p, c, r));
  }));
  final removeChunk =
      _idle(NativeCallable<_StrStrCallFn>.listener((Pointer<Void> self, McStr parent, McStr chunkId, Pointer<Void> call) {
    final p = _read(parent);
    final c = _read(chunkId);
    _answer(call, () => _instance<IndexAdapter>(self).removeChunk(p, c));
  }));
  final removeChunks = _idle(NativeCallable<_StrCallFn>.listener((Pointer<Void> self, McStr parent, Pointer<Void> call) {
    final p = _read(parent);
    _answer(call, () => _instance<IndexAdapter>(self).removeChunks(p));
  }));
  final iterateChunks = _idle(NativeCallable<_CallFn>.listener((Pointer<Void> self, Pointer<Void> call) {
    _answer(call, () => _instance<IndexAdapter>(self).chunks(), (call, List<IndexChunk> chunks) {
      using((arena) {
        for (final chunk in chunks) {
          _x.callPushTriple(
              call, _str(arena, chunk.parent), _str(arena, chunk.chunkId), _str(arena, chunk.record));
        }
      });
      return _callOk;
    });
  }));
  final evictionCandidates = _idle(NativeCallable<_IndexCandidatesFn>.listener(
      (Pointer<Void> self, McIndexQuery query, int count, McIndexFilters filters, Pointer<Void> call) {
    final paramsJson = _read(query.paramsJson);
    final q = IndexQuery(
      orderBy: _read(query.orderBy),
      ascending: query.ascending != 0,
      params: paramsJson.isEmpty ? const {} : (jsonDecode(paramsJson) as Map).cast<String, Object?>(),
    );
    final excludePinned = filters.excludePinned != 0;
    final notExpired = filters.notExpired != 0;
    _answer(
        call,
        () => _instance<IndexAdapter>(self)
            .evictionCandidates(q, count, excludePinned: excludePinned, notExpired: notExpired),
        _pushKeys);
  }));
}

_IndexCallables? _indexCallables;

// ── Eviction policies ───────────────────────────────────────────────────────

PolicyEntry _policyEntry(McPolicyEntry e) {
  final parent = _read(e.parentKey);
  return PolicyEntry(
    key: _read(e.key),
    url: _read(e.url),
    parentKey: parent.isEmpty ? null : parent,
    tags: [for (var i = 0; i < e.tagCount; i++) _read(e.tags[i])],
    totalSize: e.totalSize < 0 ? null : e.totalSize,
    cachedBytes: e.cachedBytes,
    createdAt: e.createdAt,
    lastAccessedAt: e.lastAccessedAt,
    expiresAt: e.expiresAt == 0 ? null : e.expiresAt,
    accessCount: e.accessCount,
    score: e.score,
    pinned: e.pinned != 0,
    complete: e.complete != 0,
    stale: e.stale != 0,
  );
}

final class _PolicyCallables {
  final destroy = _idle(NativeCallable<_DestroyFn>.listener(_destroy));
  final attach = _idle(NativeCallable<_AttachFn>.listener(_attach));
  final evictionCandidates = _idle(NativeCallable<_PolicyCandidatesFn>.listener((Pointer<Void> self,
      Pointer<Pointer<McPolicyEntry>> entries, int entryCount, int count, Pointer<Void> call) {
    final list = [for (var i = 0; i < entryCount; i++) _policyEntry(entries[i].ref)];
    _answer(call, () => _instance<EvictionPolicy>(self).evictionCandidates(list, count), _pushKeys);
  }));
  final queryDescriptor = _idle(NativeCallable<_CallFn>.listener((Pointer<Void> self, Pointer<Void> call) {
    _answer(call, () => _instance<EvictionPolicy>(self).queryDescriptor(),
        (call, IndexQuery? query) => _stringOrNotFound(call, query == null ? null : jsonEncode(query.toJson())));
  }));
}

_PolicyCallables? _policyCallables;

// ── Cache plugins ───────────────────────────────────────────────────────────

final class _Context implements PluginContext {
  _Context(this._ctx)
      : url = _read(_x.ctxUrl(_ctx)),
        cacheKey = _read(_x.ctxCacheKey(_ctx)),
        size = _sizeOrNull(_x.ctxSize(_ctx));

  static int? _sizeOrNull(int size) => size < 0 ? null : size;

  final Pointer<Void> _ctx;
  bool _open = true;

  @override
  final String url;
  @override
  final String cacheKey;
  @override
  final int? size;

  @override
  Future<Uint8List?> readRange(int from, int to) {
    if (!_open) throw StateError('PluginContext.readRange after the hook completed');
    if (to <= from) return Future.value(Uint8List(0));
    return offloadForExtension(_nativeReadRange, (_ctx, from, to));
  }
}

Uint8List? _nativeReadRange((Pointer<Void>, int, int) a) {
  final (ctx, from, to) = a;
  final dst = calloc<Uint8>(to - from);
  try {
    final n = _x.ctxReadRange(ctx, from, to, dst);
    return n < 0 ? null : Uint8List.fromList(dst.asTypedList(n));
  } finally {
    calloc.free(dst);
  }
}

/// [_answer] for a hook: the context closes when the call completes.
void _hook<T>(Pointer<Void> ctx, Pointer<Void> call, FutureOr<T> Function(_Context) method,
    [int Function(Pointer<Void> call, T value)? deliver]) {
  final context = _Context(ctx);
  _answer<T>(call, () async {
    try {
      return await method(context);
    } finally {
      context._open = false;
    }
  }, deliver);
}

String? _orNull(String value) => value.isEmpty ? null : value;

final class _PluginCallables {
  final destroy = _idle(NativeCallable<_DestroyFn>.listener(_destroy));
  final attach = _idle(NativeCallable<_AttachFn>.listener(_attach));
  final requestWillStart = _idle(NativeCallable<_CtxCallFn>.listener((Pointer<Void> self, Pointer<Void> ctx, Pointer<Void> call) {
    _hook(ctx, call, (c) => _instance<CachePlugin>(self).requestWillStart(c));
  }));
  final cacheKeyWillResolve =
      _idle(NativeCallable<_CtxStrCallFn>.listener((Pointer<Void> self, Pointer<Void> ctx, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _hook(ctx, call, (c) => _instance<CachePlugin>(self).cacheKeyWillResolve(c, k), (call, String? next) {
      if (next != null) _setString(call, next);
      return _callOk;
    });
  }));
  final cacheWillRead =
      _idle(NativeCallable<_CtxStrCallFn>.listener((Pointer<Void> self, Pointer<Void> ctx, McStr path, Pointer<Void> call) {
    final p = _orNull(_read(path));
    _hook(ctx, call, (c) => _instance<CachePlugin>(self).cacheWillRead(c, p));
  }));
  final cacheWillWrite =
      _idle(NativeCallable<_CtxStrCallFn>.listener((Pointer<Void> self, Pointer<Void> ctx, McStr path, Pointer<Void> call) {
    final p = _orNull(_read(path));
    _hook(ctx, call, (c) => _instance<CachePlugin>(self).cacheWillWrite(c, p));
  }));
  final cacheWillEvict =
      _idle(NativeCallable<_CtxStrCallFn>.listener((Pointer<Void> self, Pointer<Void> ctx, McStr key, Pointer<Void> call) {
    final k = _read(key);
    _hook(ctx, call, (c) => _instance<CachePlugin>(self).cacheWillEvict(c, k), (call, bool evict) {
      if (!evict) _x.callSetInt(call, 0);
      return _callOk;
    });
  }));
  final handlerDidError =
      _idle(NativeCallable<_CtxStrCallFn>.listener((Pointer<Void> self, Pointer<Void> ctx, McStr error, Pointer<Void> call) {
    final e = _read(error);
    _hook(ctx, call, (c) => _instance<CachePlugin>(self).handlerDidError(c, e), _stringOrNotFound);
  }));
}

_PluginCallables? _pluginCallables;

// ── HTTP transports ─────────────────────────────────────────────────────────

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

final class _TransportCallables {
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
    try {
      _instance<HttpTransport>(self).start(copy, ex);
    } catch (error) {
      ex.complete(error.toString());
    }
  }));
  final cancel = _idle(NativeCallable<_CancelFn>.listener((Pointer<Void> self, McStr url) {
    final u = _read(url);
    (_slots[self.address]?.extension as HttpTransport?)?.cancel(u);
  }));
}

_TransportCallables? _transportCallables;

// ── Wrapping ────────────────────────────────────────────────────────────────

/// The C handles a cache's Dart extensions were wrapped into, for
/// `mc_config_t`.
final class WrappedExtensions {
  WrappedExtensions._();

  Pointer<Void> storageAdapter = nullptr;
  Pointer<Void> indexAdapter = nullptr;
  Pointer<Void> evictionPolicy = nullptr;
  Pointer<Void> http = nullptr;

  /// One per [CachePlugin] in [CacheConfig.plugins], in order.
  final List<Pointer<Void>> plugins = [];

  final List<int> _ids = [];

  /// Wraps every Dart extension in [config], or returns null when it has none.
  static WrappedExtensions? of(CacheConfig config) {
    final policy = config.evictionPolicy;
    final plugins = config.plugins.whereType<CachePlugin>().toList();
    if (config.storageAdapter == null &&
        config.indexAdapter == null &&
        config.http == null &&
        policy is! EvictionPolicy &&
        plugins.isEmpty) {
      return null;
    }
    _x;
    final wrapped = WrappedExtensions._();
    try {
      if (config.storageAdapter case final adapter?) {
        wrapped.storageAdapter = wrapped._wrapStorageAdapter(adapter);
      }
      if (config.indexAdapter case final adapter?) {
        wrapped.indexAdapter = wrapped._wrapIndexAdapter(adapter);
      }
      if (policy is EvictionPolicy) wrapped.evictionPolicy = wrapped._wrapEvictionPolicy(policy);
      if (config.http case final transport?) wrapped.http = wrapped._wrapHttpTransport(transport);
      for (final plugin in plugins) {
        wrapped.plugins.add(wrapped._wrapCachePlugin(plugin));
      }
    } catch (_) {
      wrapped._release();
      rethrow;
    }
    return wrapped;
  }

  /// `mc_create` has taken what it owns, success or not. The transport is
  /// shared rather than owned, so this releases the reference wrapping made.
  void created() {
    if (http != nullptr) _x.transportRelease(http);
    storageAdapter = indexAdapter = evictionPolicy = http = nullptr;
    plugins.clear();
  }

  /// Stops host services for good, before the cache that provides them is
  /// destroyed.
  void detach() {
    for (final id in _ids) {
      _slots[id]?.detach();
    }
  }

  void _release() {
    if (storageAdapter != nullptr) _x.storageRelease(storageAdapter);
    if (indexAdapter != nullptr) _x.indexRelease(indexAdapter);
    if (evictionPolicy != nullptr) _x.policyRelease(evictionPolicy);
    plugins.forEach(_x.pluginRelease);
    created();
  }

  Pointer<Void> _wrapStorageAdapter(StorageAdapter adapter) {
    final c = _storageCallables ??= _StorageCallables();
    return _wrap(adapter, (self) {
      final v = calloc<McStorageAdapterVtable>();
      try {
        v.ref
          ..structSize = sizeOf<McStorageAdapterVtable>()
          ..flags = _extDefers
          ..callTimeoutMs = _timeoutMs(adapter)
          ..destroy = c.destroy.nativeFunction
          ..attach = c.attach.nativeFunction
          ..writeAt = c.writeAt.nativeFunction
          ..readAt = c.readAt.nativeFunction
          ..remove = c.remove.nativeFunction
          ..size = c.size.nativeFunction
          ..filePath = adapter.keepsFiles ? c.filePath.nativeFunction : nullptr
          ..installFile = c.installFile.nativeFunction;
        return _x.storageWrap(v, self);
      } finally {
        calloc.free(v);
      }
    });
  }

  Pointer<Void> _wrapIndexAdapter(IndexAdapter adapter) {
    final c = _indexCallables ??= _IndexCallables();
    final caps = adapter.capabilities;
    final chunks = caps.contains(IndexCapability.granularChunks);
    final query = caps.contains(IndexCapability.query);
    return _wrap(adapter, (self) {
      final v = calloc<McIndexAdapterVtable>();
      try {
        v.ref
          ..structSize = sizeOf<McIndexAdapterVtable>()
          ..flags = _extDefers
          ..callTimeoutMs = _timeoutMs(adapter)
          ..destroy = c.destroy.nativeFunction
          ..attach = c.attach.nativeFunction
          ..caps = (chunks ? _indexCapGranularChunks : 0) | (query ? _indexCapQuery : 0)
          ..getEntry = c.getEntry.nativeFunction
          ..putEntry = c.putEntry.nativeFunction
          ..removeEntry = c.removeEntry.nativeFunction
          ..iterate = c.iterate.nativeFunction
          ..getMeta = c.getMeta.nativeFunction
          ..putMeta = c.putMeta.nativeFunction
          ..replaceAll = c.replaceAll.nativeFunction
          ..setFollowsExternalWrites = c.setFollowsExternalWrites.nativeFunction
          ..putChunk = chunks ? c.putChunk.nativeFunction : nullptr
          ..removeChunk = chunks ? c.removeChunk.nativeFunction : nullptr
          ..removeChunks = chunks ? c.removeChunks.nativeFunction : nullptr
          ..iterateChunks = chunks ? c.iterateChunks.nativeFunction : nullptr
          ..evictionCandidates = query ? c.evictionCandidates.nativeFunction : nullptr;
        return _x.indexWrap(v, self);
      } finally {
        calloc.free(v);
      }
    });
  }

  Pointer<Void> _wrapEvictionPolicy(EvictionPolicy policy) {
    final c = _policyCallables ??= _PolicyCallables();
    return _wrap(policy, (self) {
      final v = calloc<McEvictionPolicyVtable>();
      try {
        v.ref
          ..structSize = sizeOf<McEvictionPolicyVtable>()
          ..flags = _extDefers
          ..callTimeoutMs = _timeoutMs(policy)
          ..destroy = c.destroy.nativeFunction
          ..attach = c.attach.nativeFunction
          ..evictionCandidates = c.evictionCandidates.nativeFunction
          ..onAccess = nullptr
          ..queryDescriptor = c.queryDescriptor.nativeFunction;
        return _x.policyWrap(v, self);
      } finally {
        calloc.free(v);
      }
    });
  }

  Pointer<Void> _wrapCachePlugin(CachePlugin plugin) {
    final c = _pluginCallables ??= _PluginCallables();
    final hooks = plugin.hooks;
    _Fn<T> hook<T extends Function>(CachePluginHook h, NativeCallable<T> callable) =>
        hooks.contains(h) ? callable.nativeFunction : nullptr;
    return _wrap(plugin, (self) {
      final v = calloc<McCachePluginVtable>();
      try {
        v.ref
          ..structSize = sizeOf<McCachePluginVtable>()
          ..flags = _extDefers
          ..callTimeoutMs = _timeoutMs(plugin)
          ..destroy = c.destroy.nativeFunction
          ..attach = c.attach.nativeFunction
          ..requestWillStart = hook(CachePluginHook.requestWillStart, c.requestWillStart)
          ..cacheKeyWillResolve = hook(CachePluginHook.cacheKeyWillResolve, c.cacheKeyWillResolve)
          ..cacheWillRead = hook(CachePluginHook.cacheWillRead, c.cacheWillRead)
          ..cacheWillWrite = hook(CachePluginHook.cacheWillWrite, c.cacheWillWrite)
          ..cacheWillEvict = hook(CachePluginHook.cacheWillEvict, c.cacheWillEvict)
          ..handlerDidError = hook(CachePluginHook.handlerDidError, c.handlerDidError);
        return _x.pluginWrap(v, self);
      } finally {
        calloc.free(v);
      }
    });
  }

  Pointer<Void> _wrapHttpTransport(HttpTransport transport) {
    final c = _transportCallables ??= _TransportCallables();
    return _wrap(transport, (self) {
      final v = calloc<McHttpTransportVtable>();
      try {
        v.ref
          ..structSize = sizeOf<McHttpTransportVtable>()
          ..flags = 0
          ..callTimeoutMs = 0
          ..destroy = c.destroy.nativeFunction
          ..attach = c.attach.nativeFunction
          ..start = c.start.nativeFunction
          ..cancel = c.cancel.nativeFunction;
        return _x.transportWrap(v, self);
      } finally {
        calloc.free(v);
      }
    });
  }

  Pointer<Void> _wrap(MediaCacheExtension extension, Pointer<Void> Function(Pointer<Void> self) wrap) {
    final id = _nextSlot++;
    _slots[id] = _Slot(extension);
    final handle = wrap(Pointer.fromAddress(id));
    if (handle == nullptr) {
      _slots.remove(id);
      throw ArgumentError.value(extension, 'extension', 'rejected by the core');
    }
    _ids.add(id);
    return handle;
  }
}