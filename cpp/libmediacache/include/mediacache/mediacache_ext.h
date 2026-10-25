#ifndef MEDIACACHE_EXT_H
#define MEDIACACHE_EXT_H

/*
 * What a host supplies through C, and how it selects the custom behaviour
 * written in C++.
 *
 * Custom storage and index adapters, eviction policies, plugins and strategies
 * are C++: the interfaces in storage_adapter.h, index_adapter.h,
 * eviction_policy.h, cache_plugin.h and cache_strategy.h, registered under a
 * type name with mediacache::register*Factory. Every host selects them by that
 * name - mc_config_t.storage_adapter_type and the like, or the handles below.
 *
 * The services a cache needs from its surroundings can be written in any
 * language that can export a C function: the HTTP transport below, and the URL
 * signer, free-space probe and connectivity handle in mediacache.h. This header
 * holds what they share: strings, the call object a signer answers through,
 * the host services a transport logs with, and the ABI version.
 *
 * Included by mediacache.h. Plain C, so bindgen, ffigen and cffi can read it.
 */

#include <stddef.h>
#include <stdint.h>

#include "log_events.h"

#ifdef __cplusplus
extern "C" {
#endif

/* ── Versioning ──────────────────────────────────────────────────────────
 *
 * Bumped when the meaning of an existing function or field changes. Adding a
 * function, a vtable method or a config field does not bump it: a vtable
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
 * borrowed for the duration their callback documents; outputs are copied by
 * the setter that receives them.
 */
typedef struct {
    const char* ptr;
    size_t len;
} mc_str_t;

/* ── Calls ───────────────────────────────────────────────────────────────
 *
 * A callback that answers with a value - the URL signer, mc_sign_url_fn - is
 * handed an `mc_call_t*`. It reports its result through the setters, then
 * finishes the call exactly once with mc_call_complete or mc_call_fail.
 * Nothing the host allocates is freed by the core, and nothing the core
 * allocates is freed by the host.
 *
 * The answer may come before the callback returns, or later from any thread,
 * which is what lets a runtime that cannot answer on a foreign thread (Dart's
 * NativeCallable.listener) implement one. Inputs stay valid until the call is
 * completed. The callback documents how long the core waits; after that the
 * operation fails with EXTENSION_TIMEOUT and `extension.call_timed_out` is
 * logged. The call itself stays alive until the host completes it, so a late
 * completion is safe, and ignored.
 *
 * After mc_call_complete or mc_call_fail the call belongs to the core again:
 * the host must not touch it. Setters called after completion are ignored.
 *
 * Callbacks run on core threads. They must be thread-safe, must not unwind (a
 * Rust panic, a C++ exception) out of the function, and must not call back
 * into the cache that called them. The thread that will complete a call must
 * never be blocked inside a cache call that is waiting on it: that deadlock
 * looks exactly like a timeout.
 */
typedef struct mc_call mc_call_t;

/* Status passed to mc_call_complete. */
#define MC_CALL_OK 0          /* Success. */
#define MC_CALL_NOT_FOUND 1   /* The callback's "absent" answer, such as no signature. */
#define MC_CALL_FAILED 2      /* Failure. Prefer mc_call_fail, which says why. */

/* A single integer result: an expiry. */
void mc_call_set_int(mc_call_t* call, int64_t value);

/* A single byte-string result: a URL. Copied. */
void mc_call_set_bytes(mc_call_t* call, const void* data, size_t len);

/* Finishes the call with an MC_CALL_* status. */
void mc_call_complete(mc_call_t* call, int status);

/* Finishes the call with MC_CALL_FAILED. `error_code` is an MC_ERROR_* string
 * such as MC_ERROR_CONFIG_ERROR, or NULL for MC_ERROR_EXTENSION_FAILED.
 * `message` may be NULL. Both are copied. */
void mc_call_fail(mc_call_t* call, const char* error_code, const char* message);

/* ── Host services ───────────────────────────────────────────────────────
 *
 * What the core offers a transport through `attach`. Valid until `destroy`
 * returns, from any thread.
 */
typedef struct mc_ext_host mc_ext_host_t;

/* Whether a record at `level` would go anywhere. Lets a host skip building
 * fields nobody will read. */
int mc_ext_log_enabled(const mc_ext_host_t* host, int level);

/* Emits a record to the process-wide sink (mc_set_log_callback). A transport
 * is shared by handle across caches, so its records carry no cacheId and do
 * not reach any one cache's sink. Event names are the host's own: prefix them
 * with the transport's name. Fields are copied by the sink, not here. */
void mc_ext_log(const mc_ext_host_t* host, int level, const char* event,
                const mc_log_field_t* fields, int field_count);

/* ── C++ implementations, by name ────────────────────────────────────────
 *
 * Storage and index adapters are selected by mc_config_t.storage_adapter_type
 * and index_adapter_type; strategies by mc_config_t.strategy, a get's strategy
 * or a strategies_json descriptor. Eviction policies and plugins can also be
 * built ahead as handles: mc_config_t.eviction_policy_instance and plugins,
 * an ordered list, take them over. Built-in names ("lru", "lfu", "decay")
 * resolve like registered ones.
 */

/* 1 if `type_name` is a built-in or registered eviction policy. */
int mc_has_eviction_policy_factory(const char* type_name);

typedef struct mc_eviction_policy* mc_eviction_policy_t;
/* Builds the policy registered as `type_name` from a JSON object of scalars
 * (NULL for none). NULL when the name is unknown or the factory fails;
 * mc_last_error says which. */
mc_eviction_policy_t mc_eviction_policy_create(const char* type_name, const char* config_json);
/* For a handle that will not be passed to mc_create after all. */
void mc_eviction_policy_release(mc_eviction_policy_t policy);

/* 1 if `type_name` is a registered plugin. */
int mc_has_cache_plugin_factory(const char* type_name);

typedef struct mc_cache_plugin* mc_cache_plugin_t;
/* Builds the plugin registered as `type_name` from a JSON object of scalars
 * (NULL for none). NULL when the name is unknown or the factory fails;
 * mc_last_error says which. */
mc_cache_plugin_t mc_cache_plugin_create(const char* type_name, const char* config_json);
/* For a handle that will not be passed to mc_create after all. */
void mc_cache_plugin_release(mc_cache_plugin_t plugin);

/* 1 if `type_name` is a registered strategy; the built-ins, always
   available, are not registrations. */
int mc_has_cache_strategy_factory(const char* type_name);

/* ── HTTP transports ─────────────────────────────────────────────────────
 *
 * The client a cache fetches with. A request is naturally asynchronous, so
 * instead of an mc_call_t it gets an exchange the host feeds as the response
 * arrives: headers once, body chunks in order, then exactly one completion.
 * The request and every string in it stay valid until mc_http_complete.
 *
 * The exchange functions may be called from any thread, including from inside
 * `start`. The core blocks a download worker on each exchange, so a transport
 * may finish later but must not wait on a cache call to do it. One that sends
 * nothing at all - no headers, chunk or completion - for the request's connect
 * plus stall timeout is abandoned: the fetch fails as a timeout, `cancel` is
 * called, and later calls on the exchange are ignored. Answering the timeouts
 * in `mc_http_request_t` yourself gives a better error sooner.
 */
typedef struct {
    mc_str_t name;
    mc_str_t value;
} mc_header_t;

typedef struct {
    mc_str_t url;
    mc_str_t method;                /* "GET", "HEAD", ... */
    const mc_header_t* headers;
    size_t header_count;
    int64_t connect_timeout_ms;     /* TCP + TLS handshake; 0 = the transport's default */
    int64_t stall_timeout_ms;       /* no bytes received for this long; 0 = the transport's default */
} mc_http_request_t;

typedef struct mc_http_exchange mc_http_exchange_t;

/* The response status and headers, once, before any body. */
void mc_http_headers(mc_http_exchange_t* exchange, int status, const mc_header_t* headers,
                     size_t header_count);
/* The next `len` bytes of body. Nonzero means stop: the request was cancelled
 * or abandoned, so complete it (any error will do) and send nothing more. */
int mc_http_body(mc_http_exchange_t* exchange, const uint8_t* data, size_t len);
/* Ends the exchange, exactly once. `error` is NULL when the response arrived
 * whole - whatever its status - and otherwise says why the transfer failed;
 * the core retries such failures as transport errors. */
void mc_http_complete(mc_http_exchange_t* exchange, const char* error);

/* The core copies the vtable when it is wrapped, so it need not outlive the
 * call. Fields past `struct_size` read as NULL. */
typedef struct {
    size_t struct_size;             /* sizeof the vtable as the host compiled it */
    /* Optional. Runs once, when the last cache using the transport lets go,
     * on whichever thread that happens. */
    void (*destroy)(void* self);
    /* Optional. Runs once, before any other method. */
    void (*attach)(void* self, const mc_ext_host_t* host);

    /* Required. Begins the request. */
    void (*start)(void* self, const mc_http_request_t* request, mc_http_exchange_t* exchange);

    /* Optional. Stops every request in flight for `url`: complete them, with
     * an error. Without it, cancellation reaches a request only through
     * mc_http_body's return value. */
    void (*cancel)(void* self, mc_str_t url);
} mc_http_transport_vtable_t;

/* A transport for mc_config_t.http. It is shared: every cache created with it
 * keeps its own reference, so one handle - one connection pool - can serve
 * many caches. Release yours when you are done creating caches with it;
 * `destroy` runs when the last cache lets go. */
typedef struct mc_http_transport* mc_http_transport_t;
/* Wraps a vtable. NULL if it is rejected, in which case `self` is still the
 * host's. */
mc_http_transport_t mc_http_transport_wrap(const mc_http_transport_vtable_t* vtable, void* self);
void mc_http_transport_release(mc_http_transport_t transport);

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_EXT_H */
