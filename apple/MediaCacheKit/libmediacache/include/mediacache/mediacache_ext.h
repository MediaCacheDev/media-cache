#ifndef MEDIACACHE_EXT_H
#define MEDIACACHE_EXT_H

/*
 * Extension points implemented in C, or in any language that can export a C
 * function: the common model every extension kind shares.
 *
 * Each kind (storage adapter, index adapter, eviction policy, plugin, strategy)
 * is a vtable of C function pointers plus a `self` pointer the host owns. The
 * core wraps it in the same C++ interface a C++ implementation would subclass,
 * so nothing downstream can tell the difference. This header holds what every
 * kind uses: strings, the call object methods report through, status codes,
 * flags and the ABI version.
 *
 * Included by mediacache.h. Plain C, so bindgen, ffigen and cffi can read it.
 */

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

/* ── Versioning ──────────────────────────────────────────────────────────
 *
 * Bumped when the meaning of an existing function or field changes. Adding a
 * function, a vtable method or a config field does not bump it: every vtable
 * starts with `struct_size`, and the core never reads past the size the host
 * compiled against, so a newer method is simply absent for an older host.
 */
#define MC_EXT_ABI_VERSION 1

/* The MC_EXT_ABI_VERSION the library was built with. A host built against a
 * newer header than the library it loads can refuse to start. */
int mc_ext_abi_version(void);

/* ── Strings ─────────────────────────────────────────────────────────────
 *
 * UTF-8 with an explicit length, never NUL-terminated: cache keys may contain
 * any byte except NUL, and length always travels with the pointer. Inputs are
 * borrowed for the duration described under "Calls" below; outputs are copied
 * by the setter that receives them.
 */
typedef struct {
    const char* ptr;
    size_t len;
} mc_str_t;

/* ── Vtable flags ────────────────────────────────────────────────────────
 *
 * Set in a vtable's `flags`. Unknown bits make registration fail rather than
 * being ignored, so a host can never believe a feature is on that the library
 * does not have.
 */

/* The host may return from a method before completing its call, and complete
 * it later from any thread. See "Deferred completion" below. */
#define MC_EXT_DEFERS 0x1u

/* ── Calls ───────────────────────────────────────────────────────────────
 *
 * Every vtable method returns void and receives an `mc_call_t*`. The host
 * reports its result through setters on the call, then finishes it exactly
 * once with mc_call_complete or mc_call_fail. Nothing the host allocates is
 * freed by the core, and nothing the core allocates is freed by the host.
 *
 * Synchronous hosts (the default) complete before the method returns. The
 * core sees the call already finished and carries on, with no thread hop and
 * no copy of inputs. Returning without completing is a bug: the operation
 * fails with EXTENSION_FAILED and `extension.call_incomplete` is logged.
 *
 * Inputs passed to a method - keys, data, buffers - are valid until it
 * returns, or for a deferring host until it completes the call.
 *
 * After mc_call_complete or mc_call_fail the call belongs to the core again:
 * the host must not touch it. Setters called after completion are ignored.
 *
 * Methods run on core threads: download workers, the index flush thread,
 * eviction and sync passes, and whichever thread called into the cache. They
 * must be thread-safe, must not unwind (a Rust panic, a C++ exception) out of
 * the function, and must not call back into the cache that called them - each
 * kind documents which of its own locks are held.
 */
typedef struct mc_call mc_call_t;

/* Status passed to mc_call_complete. */
#define MC_CALL_OK 0          /* Success. */
#define MC_CALL_NOT_FOUND 1   /* The method's "absent" answer: no such key, a read miss. */
#define MC_CALL_FAILED 2      /* Failure. Prefer mc_call_fail, which says why. */
#define MC_CALL_UNSUPPORTED 3 /* Declined; the core does what it would with no method at all. */

/* A single integer result: a byte count, a size. */
void mc_call_set_int(mc_call_t* call, int64_t value);

/* A single byte-string result: a record, a path. Copied. */
void mc_call_set_bytes(mc_call_t* call, const void* data, size_t len);

/* Appends one row to a list result. Copied. Which arity a method expects -
 * keys, key/record pairs, parent/id/record triples - is part of that method's
 * documentation. */
void mc_call_push_str(mc_call_t* call, mc_str_t value);
void mc_call_push_pair(mc_call_t* call, mc_str_t first, mc_str_t second);
void mc_call_push_triple(mc_call_t* call, mc_str_t first, mc_str_t second, mc_str_t third);

/* Finishes the call with an MC_CALL_* status. */
void mc_call_complete(mc_call_t* call, int status);

/* Finishes the call with MC_CALL_FAILED. `error_code` is an MC_ERROR_* string
 * such as MC_ERROR_STORAGE_ERROR, or NULL for MC_ERROR_EXTENSION_FAILED.
 * `message` may be NULL. Both are copied. */
void mc_call_fail(mc_call_t* call, const char* error_code, const char* message);

/* ── Deferred completion ─────────────────────────────────────────────────
 *
 * A vtable that sets MC_EXT_DEFERS may return without completing, and complete
 * later from any thread - which is the only way a host whose runtime cannot
 * answer synchronously from a foreign thread (Dart's NativeCallable.listener)
 * can implement anything. The core copies the method's inputs into the call
 * before invoking it, so they stay valid until completion, and waits up to the
 * registration's timeout (30 s by default).
 *
 * On timeout the operation fails with EXTENSION_TIMEOUT and
 * `extension.call_timed_out` is logged. The call itself stays alive until the
 * host completes it, so a late completion is safe, and ignored.
 *
 * The thread that will complete a call must never be blocked inside a cache
 * call that is waiting on it. That deadlock looks exactly like a timeout.
 *
 * Some methods run where the core cannot wait - on every cache hit, or inside
 * an eviction pass. Each kind lists them; a deferring vtable must leave them
 * NULL, and registration fails if it does not.
 */

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_EXT_H */
