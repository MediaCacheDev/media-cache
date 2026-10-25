import 'dart:async';
import 'dart:isolate';

/// Runs `call(argument)` on a helper isolate and returns its result.
///
/// Desktop cache calls block: a cold `get()` waits for the whole download.
/// Run on the calling isolate they would freeze it - the UI isolate, usually -
/// and they would deadlock a Dart extension, whose answers are delivered on
/// that same isolate while the cache waits for them. So every call that can
/// block, or reach an extension, comes through here.
///
/// [call] must be a static or top-level function, and [argument] and the
/// result must be sendable: a closure written inside an instance method
/// carries that method's whole scope across, `this` included. Pointers are
/// sendable; strings a call returns in thread-local buffers must be copied
/// inside [call], on the worker's thread.
Future<R> offload<A, R>(R Function(A) call, A argument) =>
    _pool.run(() => call(argument));

/// [offload] for a call a Dart extension makes into the core while one of its
/// own methods is pending - a plugin reading the body it was called for, a
/// transport handing over a chunk. These get workers of their own: queued
/// behind cache calls that are waiting on that very method, they would
/// deadlock until it timed out.
Future<R> offloadForExtension<A, R>(R Function(A) call, A argument) =>
    _extensionPool.run(() => call(argument));

final _pool = _WorkerPool(8);
final _extensionPool = _WorkerPool(4);

/// Long-lived workers, spawned as calls need them. A call goes to an idle
/// worker, else to a new one while under [_max], else to the least busy.
final class _WorkerPool {
  _WorkerPool(this._max);

  final int _max;
  final List<_Worker> _workers = [];

  Future<R> run<R>(R Function() job) => _pick().run(job);

  _Worker _pick() {
    for (final worker in _workers) {
      if (worker.inFlight == 0) return worker;
    }
    if (_workers.length < _max) {
      final worker = _Worker();
      _workers.add(worker);
      return worker;
    }
    return _workers.reduce((a, b) => a.inFlight <= b.inFlight ? a : b);
  }
}

final class _Worker {
  _Worker() : _commands = _spawn();

  final Future<SendPort> _commands;
  int inFlight = 0;

  Future<R> run<R>(R Function() job) async {
    inFlight++;
    final reply = RawReceivePort();
    final done = Completer<R>();
    reply.handler = (Object? message) {
      reply.close();
      final (ok, value, stack) = message as (bool, Object?, String?);
      if (ok) {
        done.complete(value as R);
      } else {
        done.completeError(value!, StackTrace.fromString(stack ?? ''));
      }
    };
    try {
      (await _commands).send((job, reply.sendPort));
      return await done.future;
    } catch (_) {
      reply.close();
      rethrow;
    } finally {
      inFlight--;
    }
  }

  static Future<SendPort> _spawn() async {
    final ready = RawReceivePort();
    final port = Completer<SendPort>();
    ready.handler = (Object? message) {
      ready.close();
      port.complete(message as SendPort);
    };
    try {
      await Isolate.spawn(_serve, ready.sendPort, debugName: 'media_cache ffi');
    } catch (_) {
      ready.close();
      rethrow;
    }
    return port.future;
  }

  static void _serve(SendPort ready) {
    final commands = RawReceivePort();
    commands.handler = (Object? message) {
      final (job, reply) = message as (Object? Function(), SendPort);
      try {
        reply.send((true, job(), null));
      } catch (error, stack) {
        _sendError(reply, error, stack);
      }
    };
    ready.send(commands.sendPort);
  }

  static void _sendError(SendPort reply, Object error, StackTrace stack) {
    try {
      reply.send((false, error, stack.toString()));
    } catch (_) {
      reply.send((false, StateError(error.toString()), stack.toString()));
    }
  }
}
