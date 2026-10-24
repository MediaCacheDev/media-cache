#ifndef MEDIACACHE_EXT_H
#define MEDIACACHE_EXT_H

/*
 * Extension points implemented in C, or in any language that can export a C
 * function: the common model every extension kind shares.
 *
 * Each kind (storage adapter, index adapter, eviction policy, plugin, strategy,
 * HTTP transport) is a vtable of C function pointers plus a `self` pointer the
 * host owns. The core wraps it in the same C++ interface a C++ implementation
 * would subclass, so nothing downstream can tell the difference. This header
 * holds what every kind uses: strings, the call object methods report through,
 * status codes, flags and the ABI version.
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

/* ── Vtables ─────────────────────────────────────────────────────────────
 *
 * Every vtable starts with the same three fields:
 *
 *   struct_size      sizeof the vtable as the host compiled it
 *   flags            MC_EXT_* bits
 *   call_timeout_ms  for MC_EXT_DEFERS: 0 = 30 s, negative = wait forever
 *
 * then `destroy` and `attach`, then the kind's methods. The core copies the
 * vtable when it is registered or wrapped, so it need not outlive the call.
 * Fields past `struct_size` read as NULL, which is how a host built against
 * an older header keeps working.
 *
 * `destroy(self)` runs once, when the last cache using the instance lets go,
 * on whichever thread that happens. `attach(self, host)` runs once, before any
 * other method, and hands over services the cache provides. Both are optional.
 */

/* ── Host services ───────────────────────────────────────────────────────
 *
 * What a cache offers the extensions it uses. Valid from `attach` until
 * `destroy` returns, from any thread.
 */
typedef struct mc_ext_host mc_ext_host_t;

/* Whether a record at `level` would go anywhere. Lets a host skip building
 * fields nobody will read. */
int mc_ext_log_enabled(const mc_ext_host_t* host, int level);

/* Emits a record through the owning cache's logger, so it carries the cache's
 * cacheId and reaches the cache's sink. Before the instance belongs to a cache,
 * records go to the process-wide sink. Event names are the host's own: prefix
 * them with the extension's name. Fields are copied by the sink, not here. */
void mc_ext_log(const mc_ext_host_t* host, int level, const char* event,
                const mc_log_field_t* fields, int field_count);

/* Storage adapters only: the path the cache's layout gives a physical key,
 * for an adapter that keeps its bytes in files of its own. Writes up to
 * `out_size` bytes including a NUL, and returns the path's full length - call
 * again with a bigger buffer when that is >= out_size. Returns -1 when the key
 * has no path, or the host is not a storage adapter's. */
int64_t mc_ext_resolve_path(const mc_ext_host_t* host, mc_str_t key, char* out, size_t out_size);

/* ── Factories and instances ─────────────────────────────────────────────
 *
 * Each kind can be registered under a type name, which every host language
 * then selects by name in its config (`storage_adapter_type = "my-store"`), or
 * wrapped as a one-off instance and passed in `mc_config_t` directly.
 *
 * Registering a name again replaces it; replacing a built-in ("filesystem")
 * logs extension.builtin_overridden. A registration that fails returns -1,
 * logs extension.registration_rejected, and leaves mc_last_error saying why.
 */

/* Builds one instance for a cache being created, on the thread calling
 * mc_create. `config_json` is the JSON object of scalars from the cache's
 * `*_config_json`, with `basePath` added. Return 0 and set `*out_self` (NULL is
 * allowed), or non-zero to fail mc_create with EXTENSION_FAILED. */
typedef int (*mc_ext_create_fn)(void* factory_data, const char* config_json, void** out_self);

/* Called once on `factory_data` when its registration is unregistered or
 * replaced, after the last mc_create using it has finished. Never at process
 * exit, when the host's runtime may already be gone. */
typedef void (*mc_ext_release_fn)(void* factory_data);

/* ── Storage adapters ────────────────────────────────────────────────────
 *
 * Where a cache keeps its bytes. The core keeps every piece of range logic and
 * hands the adapter physical keys - `<cacheKey>`, or `<cacheKey>#seg<N>` for
 * segmented video - to store as random-access blobs.
 *
 * Every method is called with the cache's store lock held, so a slow adapter
 * slows every byte operation of that cache, and calling back into the cache
 * from a method deadlocks.
 */
typedef struct {
    size_t struct_size;
    uint32_t flags;
    int64_t call_timeout_ms;
    void (*destroy)(void* self);
    void (*attach)(void* self, const mc_ext_host_t* host);

    /* Required. */

    /* Writes `len` bytes at `offset`, growing the object as needed. */
    void (*write_at)(void* self, mc_str_t key, int64_t offset, const uint8_t* data, size_t len,
                     mc_call_t* call);
    /* Reads up to `len` bytes at `offset` into `dst`: mc_call_set_int with the
     * count read. MC_CALL_NOT_FOUND for no such object or offset.
     * MC_CALL_UNSUPPORTED for a backend whose bytes cannot be read back: the
     * read then fails with STORAGE_UNREADABLE rather than looking like a miss. */
    void (*read_at)(void* self, mc_str_t key, int64_t offset, uint8_t* dst, size_t len,
                    mc_call_t* call);
    /* Removes the object. Absent is not an error. */
    void (*remove)(void* self, mc_str_t key, mc_call_t* call);

    /* Optional. */

    /* mc_call_set_int with the object's size; MC_CALL_NOT_FOUND when absent. */
    void (*size)(void* self, mc_str_t key, mc_call_t* call);
    /* mc_call_set_int with the bytes held across every object. */
    void (*total_bytes)(void* self, mc_call_t* call);
    /* mc_call_set_bytes with a file holding exactly the object's bytes, which
     * the core may mmap and hand to callers as the result's file. Present means
     * results can have files; MC_CALL_NOT_FOUND means this object has none. */
    void (*file_path)(void* self, mc_str_t key, mc_call_t* call);
    /* Adopts the file at `src_path` as the object, moving it when `move` is
     * non-zero: mc_call_set_int with its size. MC_CALL_UNSUPPORTED makes the
     * core read the file and write it through write_at instead. */
    void (*install_file)(void* self, mc_str_t key, mc_str_t src_path, int move, mc_call_t* call);
} mc_storage_adapter_vtable_t;

int mc_register_storage_adapter(const char* type_name, const mc_storage_adapter_vtable_t* vtable,
                                mc_ext_create_fn create, void* factory_data,
                                mc_ext_release_fn release);
/* 1 if a registration was removed, else 0. Removing an override of
 * "filesystem" brings the built-in back. Caches already created keep theirs. */
int mc_unregister_storage_adapter(const char* type_name);

/* A one-off instance for mc_config_t.storage_adapter, which takes ownership.
 * NULL if the vtable is rejected, in which case `self` is still the host's. */
typedef struct mc_storage_adapter* mc_storage_adapter_t;
mc_storage_adapter_t mc_storage_adapter_wrap(const mc_storage_adapter_vtable_t* vtable, void* self);
/* For an instance that will not be passed to mc_create after all. */
void mc_storage_adapter_release(mc_storage_adapter_t adapter);

/* ── Index adapters ──────────────────────────────────────────────────────
 *
 * Where a cache keeps its metadata. The core owns the in-memory index, the
 * flush cadence and all serialisation; the adapter stores opaque records keyed
 * by cache key and never parses them.
 *
 * Called mostly from the cache's flush thread and while it loads. Calling back
 * into the cache from a method deadlocks.
 */

/* Capability tiers, set in `caps`. Each one requires its methods. */
#define MC_INDEX_CAP_GRANULAR_CHUNKS 0x1u /* put_chunk, remove_chunk, remove_chunks, iterate_chunks */
#define MC_INDEX_CAP_QUERY 0x2u           /* eviction_candidates */
#define MC_INDEX_CAP_ATOMIC 0x4u          /* native atomic counters, for shared stats */

/* How an eviction policy ranks entries, for an adapter that can rank them
 * itself. `order_by` is an entry field (`lastAccessedAt`, `accessCount`) or
 * `decayRank`: ln(score) + lambda * lastAccessedAt, ascending, with rows whose
 * score <= 0 first. `params_json` holds the numbers a derived order needs,
 * such as {"lambda": ...}. */
typedef struct {
    mc_str_t order_by;
    int ascending;
    mc_str_t params_json;
} mc_index_query_t;

/* Filters every eviction query must honour. */
typedef struct {
    int exclude_pinned;
    int not_expired;  /* size eviction keeps expired entries as candidates */
} mc_index_filters_t;

typedef struct {
    size_t struct_size;
    uint32_t flags;
    int64_t call_timeout_ms;
    void (*destroy)(void* self);
    void (*attach)(void* self, const mc_ext_host_t* host);
    uint32_t caps; /* MC_INDEX_CAP_* */

    /* Required. */

    /* mc_call_set_bytes with the record; MC_CALL_NOT_FOUND when absent. */
    void (*get_entry)(void* self, mc_str_t key, mc_call_t* call);
    /* Inserts or replaces the record. */
    void (*put_entry)(void* self, mc_str_t key, mc_str_t record, mc_call_t* call);
    /* Removes the record. Absent is not an error. */
    void (*remove_entry)(void* self, mc_str_t key, mc_call_t* call);
    /* mc_call_push_pair(key, record) for every record. */
    void (*iterate)(void* self, mc_call_t* call);
    /* mc_call_set_bytes with the index-wide meta document; MC_CALL_NOT_FOUND
     * when none has been written. */
    void (*get_meta)(void* self, mc_call_t* call);
    void (*put_meta)(void* self, mc_str_t json, mc_call_t* call);

    /* Optional. */

    /* "These are all the records": store exactly these, dropping any others.
     * NULL or MC_CALL_UNSUPPORTED: the core puts each record and removes the
     * rest itself. */
    void (*replace_all)(void* self, const mc_str_t* keys, const mc_str_t* records, size_t count,
                        mc_call_t* call);
    /* Another process or cache may write the same store, so anything cached
     * about its layout can go stale between calls. */
    void (*set_follows_external_writes)(void* self, int follows);

    /* MC_INDEX_CAP_GRANULAR_CHUNKS: one row per chunk of a composite entry,
     * keyed by parent and chunk id, instead of a chunk table packed into the
     * parent's record. */
    void (*put_chunk)(void* self, mc_str_t parent, mc_str_t chunk_id, mc_str_t record,
                      mc_call_t* call);
    void (*remove_chunk)(void* self, mc_str_t parent, mc_str_t chunk_id, mc_call_t* call);
    void (*remove_chunks)(void* self, mc_str_t parent, mc_call_t* call);
    /* mc_call_push_triple(parent, chunk_id, record) for every chunk. */
    void (*iterate_chunks)(void* self, mc_call_t* call);

    /* MC_INDEX_CAP_QUERY: up to `count` keys in eviction order, first to go
     * first, by mc_call_push_str. Pushing none - for an `order_by` the adapter
     * does not know - makes the core rank in memory. */
    void (*eviction_candidates)(void* self, mc_index_query_t query, int count,
                                mc_index_filters_t filters, mc_call_t* call);
} mc_index_adapter_vtable_t;

int mc_register_index_adapter(const char* type_name, const mc_index_adapter_vtable_t* vtable,
                              mc_ext_create_fn create, void* factory_data,
                              mc_ext_release_fn release);
/* 1 if a registration was removed, else 0. Removing an override of
 * "filesystem" brings the built-in back. Caches already created keep theirs. */
int mc_unregister_index_adapter(const char* type_name);

/* A one-off instance for mc_config_t.index_adapter, which takes ownership.
 * NULL if the vtable is rejected, in which case `self` is still the host's. */
typedef struct mc_index_adapter* mc_index_adapter_t;
mc_index_adapter_t mc_index_adapter_wrap(const mc_index_adapter_vtable_t* vtable, void* self);
/* For an instance that will not be passed to mc_create after all. */
void mc_index_adapter_release(mc_index_adapter_t adapter);

/* ── Eviction policies ───────────────────────────────────────────────────
 *
 * Which entries go first when a cache is over budget. The core keeps the
 * budget, the pass, pins, in-flight downloads and plugin vetoes; the policy
 * only ranks the candidates it is shown, and optionally keeps the
 * per-entry bookkeeping its ranking needs.
 *
 * Built-in types "lru", "lfu" and "decay" are registrations like any other:
 * selecting one by name, or registering over it, works as for a custom type.
 */

/* What a policy sees of an entry. Pinned entries and downloads in flight are
 * never candidates. A candidate with a `parent_key` stands for one chunk of a
 * chunk-evicted video, under a key the core made up: rank it like any other.
 * Strings and arrays are valid for the method call (until completion, for a
 * deferring vtable). */
typedef struct {
    mc_str_t key;
    mc_str_t url;            /* empty for a chunk */
    mc_str_t parent_key;     /* non-empty for a chunk */
    const mc_str_t* tags;
    size_t tag_count;
    int64_t total_size;      /* -1 when unknown */
    int64_t cached_bytes;
    int64_t created_at;      /* epoch ms */
    int64_t last_accessed_at;
    int64_t expires_at;      /* 0 = no expiry */
    int64_t access_count;
    double score;            /* the decay score the bookkeeping maintains */
    int pinned;
    int complete;
    int stale;
} mc_policy_entry_t;

/* The bookkeeping `on_access` may change, set to the entry's current values. */
typedef struct {
    double score;
    int64_t access_count;
    int64_t last_accessed_at;
} mc_policy_access_t;

typedef struct {
    size_t struct_size;
    uint32_t flags;
    int64_t call_timeout_ms;
    void (*destroy)(void* self);
    void (*attach)(void* self, const mc_ext_host_t* host);

    /* Required. */

    /* Up to `count` keys in eviction order, first to go first, by
     * mc_call_push_str. `entries` is an array of `entry_count` pointers - not
     * structs, so the struct can grow without changing how a host walks it.
     * Pushing none ends the pass with nothing evicted. */
    void (*eviction_candidates)(void* self, const mc_policy_entry_t* const* entries,
                                size_t entry_count, int count, mc_call_t* call);

    /* Optional. */

    /* Runs on every cache hit, with the index locked, so it must be quick and
     * cannot defer: a deferring vtable must leave it NULL. NULL keeps the
     * built-in bookkeeping (score decays and gains 1, access_count + 1,
     * last_accessed_at = now). */
    void (*on_access)(void* self, const mc_policy_entry_t* entry, mc_policy_access_t* access,
                      int64_t now_ms);
    /* The ranking as one sort key, so an index adapter with MC_INDEX_CAP_QUERY
     * can rank in its backend instead: mc_call_set_bytes with
     * {"orderBy": "...", "ascending": true, "params": {...}}, the fields of
     * mc_index_query_t. MC_CALL_NOT_FOUND when the ranking cannot be put that
     * way, which is also what NULL means. */
    void (*query_descriptor)(void* self, mc_call_t* call);
} mc_eviction_policy_vtable_t;

int mc_register_eviction_policy(const char* type_name, const mc_eviction_policy_vtable_t* vtable,
                                mc_ext_create_fn create, void* factory_data,
                                mc_ext_release_fn release);
/* 1 if a registration was removed, else 0. Removing an override of a
 * built-in brings the built-in back. Caches already created keep theirs. */
int mc_unregister_eviction_policy(const char* type_name);
/* 1 if `type_name` is a built-in or registered policy, from C or C++. */
int mc_has_eviction_policy_factory(const char* type_name);

/* A policy instance for mc_config_t.eviction_policy_instance, which takes
 * ownership. */
typedef struct mc_eviction_policy* mc_eviction_policy_t;
/* Wraps a vtable. NULL if it is rejected, in which case `self` is still the
 * host's. */
mc_eviction_policy_t mc_eviction_policy_wrap(const mc_eviction_policy_vtable_t* vtable, void* self);
/* Builds the policy registered as `type_name` - a built-in, or a C or C++
 * registration - from a JSON object of scalars (NULL for none). NULL when the
 * name is unknown or the factory fails; mc_last_error says which. */
mc_eviction_policy_t mc_eviction_policy_create(const char* type_name, const char* config_json);
/* For an instance that will not be passed to mc_create after all. */
void mc_eviction_policy_release(mc_eviction_policy_t policy);

/* ── Cache plugins ───────────────────────────────────────────────────────
 *
 * Hooks around every get, run in the order mc_config_t.plugins lists them.
 * Every hook is optional: NULL does what the C++ default does (nothing, the
 * key unchanged, allow). A hook that fails does what a throwing C++ hook
 * does: request_will_start, cache_key_will_resolve and cache_will_read fail
 * the get, cache_will_write discards the download, and cache_will_evict
 * keeps the entry. A failed get is then offered to handler_did_error.
 *
 * The read and write hooks observe or reject; they never change the bytes.
 * Encryption at rest belongs in a storage adapter.
 */

/* The request a hook is called for. It and the strings it returns are valid
 * until the hook's call completes. */
typedef struct mc_plugin_ctx mc_plugin_ctx_t;

mc_str_t mc_plugin_ctx_url(const mc_plugin_ctx_t* ctx);
mc_str_t mc_plugin_ctx_cache_key(const mc_plugin_ctx_t* ctx);
/* Size of the stored body in cache_will_read and cache_will_write; -1 in the
 * other hooks. */
int64_t mc_plugin_ctx_size(const mc_plugin_ctx_t* ctx);
/* Copies [from, to) of that body into `dst`, which has room for to - from
 * bytes, through the storage adapter - so it works when there is no file. A
 * range past the end is cut short there, as read(2) would. Returns the count
 * copied (0 from the end on), or -1 when the range is not stored, in the
 * other hooks, or once the call has completed (or timed out). */
int64_t mc_plugin_ctx_read_range(const mc_plugin_ctx_t* ctx, int64_t from, int64_t to,
                                 uint8_t* dst);

typedef struct {
    size_t struct_size;
    uint32_t flags;
    int64_t call_timeout_ms;
    void (*destroy)(void* self);
    void (*attach)(void* self, const mc_ext_host_t* host);

    /* All optional. */

    /* Once per get, before the cache or the network is consulted. Fail it to
     * refuse the request. */
    void (*request_will_start)(void* self, const mc_plugin_ctx_t* ctx, mc_call_t* call);
    /* mc_call_set_bytes with the key to use instead of `key`, or complete
     * without one to keep it. `key` is the previous plugin's answer. */
    void (*cache_key_will_resolve)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t key,
                                   mc_call_t* call);
    /* A whole-file hit, before it is returned. Failing fails the get; the
     * entry stays cached. `file_path` is empty when the storage adapter keeps
     * no files: read through mc_plugin_ctx_read_range instead. */
    void (*cache_will_read)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t file_path,
                            mc_call_t* call);
    /* A whole-file download, stored but not yet indexed. Failing discards it
     * and fails the get. */
    void (*cache_will_write)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t file_path,
                             mc_call_t* call);
    /* Before `key` is evicted: mc_call_set_int(call, 0) keeps it, and the
     * pass moves on to the next candidate. Failing keeps it too, and is
     * logged as plugin.hook_failed. */
    void (*cache_will_evict)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t key,
                             mc_call_t* call);
    /* A get failed with `error`. mc_call_set_bytes with the key of a stored
     * entry - a placeholder, an offline page - answers it with that entry,
     * whatever its freshness: the result has from_fallback set, and
     * plugin.fallback_served is logged. Complete without bytes, or
     * MC_CALL_NOT_FOUND, to let the next plugin try; a key with nothing
     * stored under it does the same. */
    void (*handler_did_error)(void* self, const mc_plugin_ctx_t* ctx, mc_str_t error,
                              mc_call_t* call);
} mc_cache_plugin_vtable_t;

int mc_register_cache_plugin(const char* type_name, const mc_cache_plugin_vtable_t* vtable,
                             mc_ext_create_fn create, void* factory_data,
                             mc_ext_release_fn release);
/* 1 if a registration was removed, else 0. Caches already created keep their
 * plugins. */
int mc_unregister_cache_plugin(const char* type_name);
/* 1 if `type_name` is a registered plugin, from C or C++. */
int mc_has_cache_plugin_factory(const char* type_name);

/* A plugin instance for mc_config_t.plugins, which takes ownership. */
typedef struct mc_cache_plugin* mc_cache_plugin_t;
/* Wraps a vtable. NULL if it is rejected, in which case `self` is still the
 * host's. */
mc_cache_plugin_t mc_cache_plugin_wrap(const mc_cache_plugin_vtable_t* vtable, void* self);
/* Builds the plugin registered as `type_name` - C or C++ - from a JSON object
 * of scalars (NULL for none). NULL when the name is unknown or the factory
 * fails; mc_last_error says which. */
mc_cache_plugin_t mc_cache_plugin_create(const char* type_name, const char* config_json);
/* For an instance that will not be passed to mc_create after all. */
void mc_cache_plugin_release(mc_cache_plugin_t plugin);

/* ── Cache strategies ────────────────────────────────────────────────────
 *
 * Which building blocks a whole-asset get runs, and in what order. A strategy
 * never touches bytes: every block moves them inside the core and hands back
 * a result, after running the plugins, events and invariants it always does.
 *
 * The one synchronous-only kind: `handle` runs on the get's thread and may
 * block, but must answer before it returns, so MC_EXT_DEFERS is refused. A
 * registered type's instance is shared by every request of the cache, so
 * `handle` must be safe to call from several threads at once.
 *
 * A type is persisted on the entries it stores, which is why strategies are
 * registered by type only, and why the built-in types cannot be replaced.
 */

/* Where an entry sits on the HTTP freshness curve. */
#define MC_FRESHNESS_FRESH 0
#define MC_FRESHNESS_STALE 1    /* servable: stale-while-revalidate or must-revalidate */
#define MC_FRESHNESS_EXPIRED 2
#define MC_FRESHNESS_MISSING 3

/* What byte-range, streaming and member fetches do under the strategy: they
 * run per range or segment and never call `handle`. */
#define MC_STREAMING_CACHE_FIRST 0
#define MC_STREAMING_NETWORK_FIRST 1
#define MC_STREAMING_CACHE_ONLY 2
#define MC_STREAMING_NETWORK_ONLY 3

/* One get's building blocks. Valid only during the `handle` call it is
 * passed to, on that call's thread; the blocks may be called in any order,
 * any number of times. A block that fails returns a failed result (NULL means
 * only that there was nothing to serve); if `handle` returns it, the get
 * fails as it would have under a built-in strategy. */
typedef struct mc_strategy_handler mc_strategy_handler_t;
/* What a block produced. Owned by the handler, so valid for the same call. */
typedef struct mc_strategy_result mc_strategy_result_t;

mc_str_t mc_handler_url(const mc_strategy_handler_t* handler);
mc_str_t mc_handler_cache_key(const mc_strategy_handler_t* handler);
/* MC_FRESHNESS_* of the entry as it was before the strategy ran. */
int mc_handler_freshness(const mc_strategy_handler_t* handler);
/* That entry's metadata: 1 and fills `out` (strings valid for the call), or 0
 * when there is none. */
int mc_handler_entry(const mc_strategy_handler_t* handler, mc_policy_entry_t* out);

/* Serve from cache: fresh entries always; stale ones and unexpired
 * must-revalidate ones only when asked. NULL on a miss. */
const mc_strategy_result_t* mc_handler_cache_match(mc_strategy_handler_t* handler, int accept_stale,
                                                   int accept_must_revalidate);
/* Fetch and store - coalesced, retried, conditional. With deadline_ms >= 0 it
 * stops waiting after that long and fails with DEADLINE_EXCEEDED while the
 * download goes on; calling it again waits for that same download. */
const mc_strategy_result_t* mc_handler_fetch_and_cache_put(mc_strategy_handler_t* handler,
                                                           int64_t deadline_ms);
/* Fetch without storing. */
const mc_strategy_result_t* mc_handler_fetch(mc_strategy_handler_t* handler);
/* The stale-if-error fallback after a failed fetch; NULL when the rules say no. */
const mc_strategy_result_t* mc_handler_serve_stale(mc_strategy_handler_t* handler);
/* Revalidates in the background; nothing waits on it. -1 (logged as
 * revalidate.failed) when it could not even be started. */
int mc_handler_revalidate(mc_strategy_handler_t* handler);
/* A cache-miss failure with `message` as its error. */
const mc_strategy_result_t* mc_handler_miss(mc_strategy_handler_t* handler, const char* message);

/* 1 when the result is a success. */
int mc_strategy_result_ok(const mc_strategy_result_t* result);
/* Why it failed; empty for a success. */
mc_str_t mc_strategy_result_error(const mc_strategy_result_t* result);

typedef struct {
    size_t struct_size;
    uint32_t flags;                 /* must be 0 */
    int64_t call_timeout_ms;        /* unused */
    void (*destroy)(void* self);
    void (*attach)(void* self, const mc_ext_host_t* host);

    int streaming;                  /* MC_STREAMING_* */
    /* Required. Returns a result one of `handler`'s blocks produced for this
     * call. Anything else - NULL, or a result from another call - fails the
     * get with STRATEGY_RESULT_INVALID. Must not call the cache's get for the
     * same key: it would wait on the download this request is about to lead. */
    const mc_strategy_result_t* (*handle)(void* self, mc_strategy_handler_t* handler);
} mc_cache_strategy_vtable_t;

/* Registers `type_name`, selected like a built-in by mc_config_t.strategy,
 * mc_get_options_t.strategy or a strategies_json descriptor, whose scalars
 * reach `create` as config_json. -1 for a built-in name. Each cache builds
 * one instance per type (and one per request whose descriptor carries
 * options). */
int mc_register_cache_strategy(const char* type_name, const mc_cache_strategy_vtable_t* vtable,
                               mc_ext_create_fn create, void* factory_data,
                               mc_ext_release_fn release);
int mc_unregister_cache_strategy(const char* type_name);
/* 1 if `type_name` is a registered strategy, from C or C++. */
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
 *
 * `flags` must be 0 and `call_timeout_ms` is unused: an exchange is always
 * asynchronous, and bounded by its request's timeouts.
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

typedef struct {
    size_t struct_size;
    uint32_t flags;
    int64_t call_timeout_ms;
    void (*destroy)(void* self);
    void (*attach)(void* self, const mc_ext_host_t* host);

    /* Required. Begins the request. */
    void (*start)(void* self, const mc_http_request_t* request, mc_http_exchange_t* exchange);

    /* Optional. Stops every request in flight for `url`: complete them, with
     * an error. Without it, cancellation reaches a request only through
     * mc_http_body's return value. */
    void (*cancel)(void* self, mc_str_t url);
} mc_http_transport_vtable_t;

/* A transport for mc_config_t.http. Unlike the instances above it is shared:
 * every cache created with it keeps its own reference, so one handle - one
 * connection pool - can serve many caches. Release yours when you are done
 * creating caches with it; `destroy` runs when the last cache lets go. */
typedef struct mc_http_transport* mc_http_transport_t;
/* Wraps a vtable. NULL if it is rejected, in which case `self` is still the
 * host's. */
mc_http_transport_t mc_http_transport_wrap(const mc_http_transport_vtable_t* vtable, void* self);
void mc_http_transport_release(mc_http_transport_t transport);

#ifdef __cplusplus
}
#endif

#endif /* MEDIACACHE_EXT_H */
