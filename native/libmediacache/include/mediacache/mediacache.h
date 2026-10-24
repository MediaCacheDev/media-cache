#ifndef MEDIACACHE_H
#define MEDIACACHE_H

#include <stdint.h>
#include <stddef.h>

#include "log_events.h"
#include "mediacache_ext.h"

#ifdef __cplusplus
extern "C" {
#endif

typedef void* mc_cache_t;
typedef void* mc_session_t;
typedef void* mc_body_t;
/* Shared online/offline state, from mc_create_connectivity_observer. */
typedef struct mc_connectivity* mc_connectivity_t;

/*
 * Signs the URL a fetch is about to use. Called with the cache key (for a
 * video member, the member URL), on a worker thread, before every fetch that
 * has no unexpired signature stored. Answer on `call`:
 *   mc_call_set_bytes  the signed URL, any length;
 *   mc_call_set_int    when it expires, epoch ms (optional; 0 = unknown);
 *   then mc_call_complete(call, MC_CALL_OK).
 * MC_CALL_NOT_FOUND fetches the plain URL. mc_call_fail fails the fetch with
 * that message. The answer may come later from any thread, within the connect
 * timeout of the struct the signer is set on (15 s when that struct sets
 * none); after that the fetch fails. Either way a
 * signed_url.resolve_failed record carries the error code (EXTENSION_TIMEOUT
 * for a late answer).
 */
typedef void (*mc_sign_url_fn)(void* ctx, mc_str_t cache_key, mc_call_t* call);

/*
 * Retry configuration is expressed as a JSON string and applied identically at
 * the cache level (mc_config_t.retry_config_json) and per-request level
 * (mc_get_options_t.retry_config_json). Hosts perform any per-lane merging
 * (cache ← item) before building the JSON payload.
 *
 * Two independent lane objects, each with its own `enabled` switch and
 * backoff curve. Schema (all fields optional; defaults match retry_policy.h):
 *   {
 *     "http": {                          // completed request, retryable status
 *       "enabled": false,                // default OFF - opt in explicitly
 *       "maxRetries": 3,                 // budget once enabled
 *       "backoff": "exponential",        // "fixed" | "exponential" | "linear"
 *       "backoffDelayMs": 1000,          // ms
 *       "maxBackoffDelayMs": 60000,      // ms; 0 = no clamp
 *       "backoffJitter": 0.2,            // ±fraction; 0 = deterministic
 *       "perStatusCode": {               // optional HTTP-status overrides
 *         "429": { "retry": true, "backoffMs": 5000, "maxRetries": 10 },
 *         "500": { "retry": false }
 *       }
 *     },
 *     "transport": {                     // request never completed (offline/DNS/reset)
 *       "enabled": true,                 // default ON
 *       "maxRetries": 3,                 // -1 = unbounded, 0 = off, >0 = cap
 *       "waitForReconnect": true,        // park on `online` before retrying
 *       "reconnectWaitMs": -1,           // -1 = unbounded, 0 = fail fast, >0 = ms
 *       "backoff": "exponential",
 *       "backoffDelayMs": 1000,
 *       "maxBackoffDelayMs": 60000,
 *       "backoffJitter": 0.2
 *     }
 *   }
 *
 * Pass NULL (or empty string) to use engine defaults.
 */

// Eviction policy constants
#define MC_EVICTION_LRU    0
#define MC_EVICTION_LFU    1
#define MC_EVICTION_DECAY  2

// Storage layout constants (mc_config_t.layout). See StorageLayout in
// range_store.h for the full per-mode semantics.
#define MC_LAYOUT_MIRROR 0
#define MC_LAYOUT_FLAT   1
#define MC_LAYOUT_HASHED 2

// TTL, in seconds. Three states, the same three every SDK exposes:
//
//   MC_TTL_UNSET (-1)  not specified - fall through to the cache default, then
//                      to Cache-Control / Expires, then to no expiry at all.
//   0                  expire immediately. The entry is still written and can
//                      still be served (stale-while-revalidate, stale-if-error);
//                      it just starts out stale, so every read revalidates.
//                      This is not a way to avoid caching - use MC_NETWORK_ONLY.
//   > 0                an explicit lifetime. Server headers are ignored.
//
// Any other negative value is treated as MC_TTL_UNSET.
//
// NOTE FOR CALLERS: 0 is a real value here, so a zero-initialised struct asks
// for "expire immediately" on every TTL field rather than "leave it to me".
// Start from mc_config_init / mc_get_options_init / mc_video_member_config_init
// instead of `= {0}`, or set the TTL fields yourself.
#define MC_TTL_UNSET (-1)

// stale-if-error (RFC 5861) constants for mc_config_t.stale_if_error and
// mc_get_options_t.stale_if_error. 0 (calloc default) = unset: the config
// falls back to unlimited, per-request options inherit the cache setting.
// >0 = only within N seconds past the entry's expiry.
#define MC_STALE_IF_ERROR_NEVER     (-1)
#define MC_STALE_IF_ERROR_UNLIMITED (-2)

// The two-value vocabulary shared by video_storage_mode ("how are the bytes
// laid out?") and video_eviction_mode ("what unit does eviction reclaim?"),
// at both cache and per-request level. UNSET is 0 so a zero-initialised
// struct means "not specified" - a distinction the core acts on, since it
// quietly adapts a defaulted mode but warns before overriding a chosen one.
typedef enum {
    MC_VIDEO_SHAPE_UNSET = 0,
    MC_VIDEO_SHAPE_WHOLE = 1,
    MC_VIDEO_SHAPE_CHUNK = 2
} mc_video_shape_t;

// Cache config - fromBytes from mc_config_init, then set the fields you care about.
// Zero-initialising means "use the default" for every field except ttl,
// where 0 is the real value "expire immediately" (see MC_TTL_UNSET).
typedef struct {
    const char* base_path;
    int64_t max_size_bytes;       // 0 = use default (500MB)
    // Cache-level strategy by type: "cache-first", "network-first",
    // "stale-while-revalidate", "cache-only", "network-only", or a type
    // registered with mediacache::registerCacheStrategyFactory. NULL/empty =
    // cache-first. A bare type found in `strategies_json` takes its options
    // from there; `strategy_config_json` overrides them.
    const char* strategy;
    const char* strategy_config_json; // JSON object of scalars; NULL = none
    const char* strategies_json;      // `[{"type": …, …scalars}]`; NULL = none
    int64_t ttl;          // seconds; MC_TTL_UNSET (-1) = use server headers, 0 = expire immediately
    int max_concurrent_downloads; // 0 = use default (6)
    int64_t cleanup_interval_ms;  // 0 = use default (3600000)
    int log_level;                // mc_log_level_t; 0 = unset → process level (warn)
    mc_log_callback_t log_callback; // where records go; NULL = process-wide sink
    void* log_user_data;          // passed back to log_callback
    const char* name;             // names this instance in every record's cacheId
    int log_raw_urls;             // 0 = redact logged URLs (default); 1 = log them raw
    int ignore_server_headers;    // boolean – ignore Cache-Control/Expires globally
    mc_http_transport_t http;     // NULL = no network; the cache keeps its own reference
    const char* retry_config_json; // RetryPolicy JSON; NULL = engine defaults
    mc_connectivity_t connectivity; // NULL = always online; the cache keeps its own reference
    int eviction_policy;          // MC_EVICTION_* (0=LRU, 1=LFU, 2=Decay); default Decay.
                                  // eviction_policy_type / _instance, below, win over it.
    int64_t decay_half_life_ms;   // 0 = use default (604800000 = 7 days)
    double size_weight;           // decay policy size weight (default 0.0)
    double age_weight;            // decay policy age weight (default 0.0)

    // Proactive sweep
    int proactive_sweep_enabled;           // boolean
    double proactive_sweep_target_pct;     // 0-100, default 50
    double proactive_sweep_interval_hours; // default 24

    // Idle cache decay
    int idle_decay_enabled;                // boolean
    double idle_decay_half_life_days;      // default 7
    int64_t idle_decay_min_budget_bytes;   // floor, default 0
    double idle_decay_sweep_interval_hours; // default 12

    // Storage pressure (opt-in; storage-pressure design §2.1). Reacts to low
    // device free space by evicting the least important entries via the
    // configured eviction policy. Push checks via mc_check_storage_pressure;
    // a std::filesystem::space(base_path) provider gives the background
    // thread periodic coverage (platform TUs may override the provider).
    int storage_pressure_enabled;              // boolean, default 0
    int64_t storage_pressure_threshold_bytes;  // 0 = default (1 GB)
    int64_t storage_pressure_target_free_bytes; // 0 = default (2 GB)
    int64_t storage_pressure_min_budget_bytes; // -1 = default (10 MB)
    int storage_pressure_aggressiveness;       // 0 gentle | 1 moderate (default) | 2 aggressive
    int64_t storage_pressure_cooldown_ms;      // 0 = default (60000)

    // Video shape. Both modes are mc_video_shape_t; MC_VIDEO_SHAPE_UNSET (0)
    // means "not specified", which is what a zero-initialised config carries
    // and what lets the core tell a deliberate choice from a default.
    int video_storage_mode;   // how the bytes are laid out
    int video_eviction_mode;  // what unit eviction reclaims
    int64_t chunk_size_bytes; // chunk unit; 0 = use default (4 MiB)

    // Video prefetch defaults (used when mc_create_session gets MC_DOWNLOAD_MODE_DEFAULT)
    int64_t prefetch_bytes;             // 0 = no initial prefetch (explicit bytes win over seconds)
    int64_t prefetch_seconds;           // 0 = no seconds-based prefetch; ignored when prefetch_bytes > 0
    int64_t fetch_ahead_seconds;        // sliding fetch-ahead window. 0 = use default (10s)
    int download_mode;      // MC_DOWNLOAD_MODE_PROGRESSIVE (0) or MC_DOWNLOAD_MODE_FULL (1)

    int include_query_string;           // -1 = use default (true), 0 = false, 1 = true

    // stale-if-error (RFC 5861): may an EXPIRED entry be served as a last
    // resort when the network attempt fails? Calloc-safe encoding:
    //   0 = default (unlimited window), MC_STALE_IF_ERROR_NEVER (-1) = never,
    //   MC_STALE_IF_ERROR_UNLIMITED (-2) = unlimited (explicit),
    //   >0 = only within N seconds past the entry's expiry.
    int64_t stale_if_error;

    // Storage layout for cached entries inside `base_path`. See StorageLayout
    // in range_store.h for full semantics.
    //   0 = MC_LAYOUT_MIRROR (default - sanitised cacheKey path becomes folders)
    //   1 = MC_LAYOUT_FLAT   (single dir, basename only; needs unique filenames)
    //   2 = MC_LAYOUT_HASHED (one opaque <fnv1a64-hex(key)>/ dir per entry)
    int layout;
    // Cache-level default NamingStrategy as a string ("original" | "uuid").
    // Per-call `mc_get_options_t.naming` always wins. NULL or
    // empty defaults to "original" (URL basename).
    const char* naming;

    // Signs fetch URLs for every request without a signer of its own; NULL =
    // fetch plain URLs. See mc_sign_url_fn.
    mc_sign_url_fn sign_url;
    void* sign_url_ctx;

    // Cache plugins, run in this order: handles from mc_cache_plugin_create
    // (a registered type) or mc_cache_plugin_wrap (a C vtable), see
    // mediacache_ext.h. mc_create takes every handle over, even when it fails.
    mc_cache_plugin_t* plugins;
    int plugin_count;

    // ── Host-swappable persistence backends (design §11.5) ──────────────
    // Select a bundled or app-registered backend by type name; pass small
    // scalar params as a JSON object string (same convention as
    // retry_config_json). NULL/empty type = filesystem default. The bundled
    // SQLite backend registers as "sqlite" (when built with MEDIACACHE_WITH_
    // SQLITE). `base_path` is injected into the scalar config automatically.
    // An unknown type aborts mc_create (returns NULL) rather than silently
    // falling back to the filesystem.
    const char* storage_adapter_type;        // e.g. "sqlite"; NULL = filesystem
    const char* storage_adapter_config_json; // JSON object of scalars; NULL = none
    const char* index_adapter_type;          // e.g. "sqlite"; NULL = filesystem
    const char* index_adapter_config_json;   // JSON object of scalars; NULL = none

    // ── Index write cadence + cross-realm coherence ─────────────────────
    // One JSON doc `{"indexPersistence":{...},"indexCoherence":{...}}` parsed
    // by the shared config parser (index-persistence design §5); the same
    // convention as retry_config_json. NULL/empty = defaults (coalesced
    // write-back, no cross-realm read-through).
    const char* index_tuning_json;

    // ── Progress event coalescing (emit-side) ───────────────────────────
    // Per-key gates applied by the core before emitting high-frequency
    // progress events. Interval + byte-delta are OR-combined; terminal
    // (100%) always flushes. 0 = unset → engine default (interval 100ms,
    // min bytes 0). Mirror the JS/native `downloadProgress*`/`cacheProgress*`
    // config knobs. downloadProgress and cacheProgress are independent.
    int download_progress_interval_ms;   // 0 = default (100)
    int64_t download_progress_min_bytes; // 0 = disabled
    int cache_progress_interval_ms;      // 0 = default (100)
    int64_t cache_progress_min_bytes;    // 0 = disabled

    // ── Index sync ──────────────────────────────────────────────────────
    // Reconciling the index against the disk: repairing entries whose byte
    // accounting has drifted, and - when sync_remove_orphaned_files is on -
    // dropping rows whose bytes are gone and reclaiming files no row owns.
    // The automatic passes only repair unless that flag is set, because a row
    // whose bytes have not landed yet is indistinguishable from one whose bytes
    // are gone (docs/sync-redesign.md §4.2).
    //
    // Reconciling on startup is ON by default, which makes it the one field here
    // that a plain boolean cannot express: a calloc'd or memset config reads 0,
    // and 0 would have to mean "off" - silently disabling a feature the design
    // says is on. That is the trap the TTLs fell into.
    //
    // A -1/0/1 tri-state does not fix it either, because 0 still has to mean
    // something, and a caller writing `sync_on_startup = 0` to turn it off would
    // be ignored. So the polarity lives in the name instead: the zero value is
    // the default, and asking for the non-default is spelled out.
    int sync_skip_on_startup;       // 0 = default (reconcile on startup), 1 = skip
    int sync_periodic;              // boolean, default 0 (off)
    int64_t sync_interval_ms;       // 0 = default (3600000 = 1 hour)
    // Phase 2: delete files on disk that no index entry claims, and the switch
    // that lets an automatic pass delete at all. Off by default, and deliberately
    // not tied to the startup pass - reconciling records is safe, deleting a
    // downgraded host's cache is not (sync-redesign.md §4.2).
    int sync_remove_orphaned_files; // boolean, default 0 (off)

    // ── Negative cache (docs/negative-caching-design.md) ────────────────
    // Stops re-requesting an asset that keeps failing: the terminal failure is
    // remembered on the entry and compared against the clock on the next
    // request, so a permanently broken image costs one request rather than one
    // per render. NULL = disabled, which is also the default -
    // `{"enabled":true}` is the whole opt-in. Same convention as
    // retry_config_json; the schema is on `negative_cache_json.h`.
    //
    // Appended rather than filed next to retry_config_json on purpose: this
    // struct is mirrored field-by-field by the Dart FFI bindings
    // (`dart/media_cache/lib/src/bindings.dart`), so inserting mid-struct
    // silently shifts every field after it in any mirror that has not caught
    // up. Additions go here.
    const char* negative_cache_json;
    // Transport timeouts in ms. 0 (calloc default) = engine default (15 s
    // connect, 30 s stall). There is no total-duration limit: a long transfer
    // that keeps receiving bytes is never cut off.
    int64_t connect_timeout_ms;  // TCP + TLS handshake
    int64_t stall_timeout_ms;    // no bytes received for this long → abort the attempt
    // Largest body held in memory, in bytes: a network-only response over it
    // fails with BODY_TOO_LARGE, and it bounds a network-only video's buffered
    // window. 0 = default (100 MB).
    int64_t max_in_memory_body_bytes;
    // One-off adapter instances (mediacache_ext.h), used in place of
    // storage_adapter_type / index_adapter_type. mc_create takes ownership
    // whether or not it succeeds. NULL = resolve by type name as above.
    mc_storage_adapter_t storage_adapter;
    mc_index_adapter_t index_adapter;
    // An eviction policy by registered name: "lru", "lfu", "decay", or a C or
    // C++ registration. Wins over `eviction_policy`; an unknown name fails
    // mc_create with CONFIG_ERROR. NULL = use `eviction_policy`.
    const char* eviction_policy_type;
    // JSON object of scalars for that policy's factory. For "decay",
    // decayHalfLifeMs / sizeWeight / ageWeight, defaulting to the fields above.
    const char* eviction_policy_config_json;
    // A policy instance (mc_eviction_policy_wrap / _create), which wins over
    // both. mc_create takes ownership whether or not it succeeds.
    mc_eviction_policy_t eviction_policy_instance;
} mc_config_t;

/*
 * Zero the struct and set the fields whose "unset" is not 0.
 *
 * Only the TTLs need this - 0 means "expire immediately" there, so a plain
 * `= {0}` would quietly ask for an always-stale cache. Every other field is
 * either a genuine boolean or encoded so that 0 is its documented default
 * (see sync_skip_on_startup for why that is worth the naming awkwardness).
 *
 * Safe to call on a struct you have already zeroed, and forward-compatible: a
 * field added later that needs a non-zero default gets it here, so callers keep
 * working.
 *
 * mc_get_options_init and mc_video_member_config_init do the same for their
 * structs, and are declared alongside them below.
 */
void mc_config_init(mc_config_t* config);

/* ───────────────────────────── Logging ──────────────────────────────
 *
 * The core emits structured records - an event name from log_events.h plus a
 * flat array of typed fields - and the host decides where they go. Nothing is
 * written anywhere until a callback is registered: a library that prints to a
 * host app's console uninvited is a nuisance.
 *
 * Fields arrive as an array rather than a JSON string so that neither side
 * allocates: the core never builds JSON, and each binding writes straight into
 * its own native structure (JSONObject, [String: Any], Map).
 *
 * Four rules for the callback, all load-bearing:
 *
 *  1. It fires from ANY thread - download workers, the index flush thread,
 *     eviction cleanup, cache sync, and detached async threads all emit. Do not
 *     assume the host logger is thread-safe; serialise if it isn't. Each record
 *     carries a `thread` field so interleaved output can be untangled.
 *  2. Every pointer is valid for the duration of the call only. Copy to retain.
 *  3. Do not call back into any mc_* function from inside it. Re-entrancy is
 *     not supported and may deadlock.
 *  4. The level is checked before fields are built, so a disabled level costs
 *     one atomic load. Registering a callback at MC_LOG_TRACE, on the other
 *     hand, is genuinely expensive - that is the intended cost of tracing.
 */

/*
 * Process-wide sink and level. These exist in addition to the per-cache pair
 * because configuration is rejected *before* a cache exists: without a
 * process-wide sink, the one record explaining why mc_create returned NULL
 * would have nowhere to go.
 *
 * Set the callback to NULL to stop emitting. Safe to call at any time from any
 * thread, though a callback swapped while records are in flight may still see
 * one more call.
 */
void mc_set_log_callback(mc_log_callback_t cb, void* user_data);
void mc_set_log_level(int level);
int mc_get_log_level(void);

/*
 * Per-cache sink and level, overriding the process-wide pair for records that
 * belong to this cache. Two caches in one process can therefore log at
 * different levels and to different places - which is the point of the
 * cacheId field being bound to every record.
 *
 * Passing cb = NULL reverts this cache to the process-wide sink.
 */
void mc_set_cache_log_callback(mc_cache_t cache, mc_log_callback_t cb, void* user_data);
void mc_set_cache_log_level(mc_cache_t cache, int level);

/*
 * Owned-delivery variant, for the same reason mc_on_event_owned exists: a Dart
 * FFI `NativeCallable.listener` runs *after* the emitting call has returned, so
 * rule 2 above (pointers valid for the call only) would leave it reading freed
 * memory. Here the core hands over a heap-allocated deep copy - the event name,
 * every field key and every string value - which the callback MUST release with
 * mc_log_record_free once consumed.
 *
 * The other three rules still apply: any thread, no re-entrancy, and the level
 * is checked before the copy is made, so a disabled level costs nothing.
 */
typedef struct {
    int level;
    const char* event;
    const mc_log_field_t* fields;
    int field_count;
} mc_log_record_t;

typedef void (*mc_log_record_callback_t)(mc_log_record_t* record, void* user_data);

void mc_set_cache_log_callback_owned(mc_cache_t cache,
                                     mc_log_record_callback_t cb,
                                     void* user_data);

/* Releases a record delivered to an owned callback. NULL-safe. */
void mc_log_record_free(mc_log_record_t* record);

/* ─────────────────────────── Last error ─────────────────────────────
 *
 * Every mc_* function contains its exceptions: a C++ exception must never cross
 * this boundary, since unwinding into a host's C, Kotlin, Swift or Dart frame is
 * undefined behaviour. What crosses instead is the function's documented failure
 * value - NULL, -1, a zeroed struct - and the reason is left here.
 *
 * Thread-local, so two threads failing at once do not overwrite each other.
 * Cleared at the fromBytes of every mc_* call, so it always describes the most
 * recent call on THIS thread and never a stale one from minutes ago. Both
 * strings stay valid until the next mc_* call on the same thread; copy to keep.
 * Returns "" when the last call succeeded.
 *
 * The same failure is also emitted as a bridge.call_failed log record, so hosts
 * that wire a log callback need not poll this at every call site.
 */
const char* mc_last_error(void);
/* One of the MC_ERROR_* constants from log_events.h, or "" when clear. */
const char* mc_last_error_code(void);
void mc_clear_last_error(void);

/* Maps "trace"/"debug"/"info"/"warn"/"error"/"silent" to mc_log_level_t.
 * Returns 0 for an unrecognised name, so callers can tell it apart from a
 * deliberate MC_LOG_SILENT. Case-sensitive, matching the JSON config. */
int mc_log_level_from_string(const char* name);

// Lifecycle
mc_cache_t mc_create(const mc_config_t* config);

// Bundled transports for mc_config_t.http (see mediacache_ext.h for writing
// one). Release the handle with mc_http_transport_release.
//
// Apple only. `cookies` = 1 joins the app's shared cookie storage, as
// URLSession does by default; 0 for a cache that must never present ambient
// credentials. A Cookie header on a request wins either way.
mc_http_transport_t mc_http_transport_urlsession(int cookies);
// libcurl. Defined by the MediaCache::curl_http library (MC_BUILD_CURL_HTTP),
// so link that to use it.
mc_http_transport_t mc_http_transport_curl(void);
void mc_destroy(mc_cache_t cache);

// Get / Has
typedef struct {
    const char* uri;      // valid until next mc_get or mc_destroy
    int from_cache;
    int64_t size_bytes;
    const char* cache_key;
    const char* error;    // NULL when no error; set on CacheOnly miss etc.
    // Stable code for a failure; NULL on success and for failures that only
    // have a message. Currently the one value is "REQUEST_SUPPRESSED" - the
    // negative cache answered from a remembered failure and NO REQUEST WAS
    // MADE. Bindings map it to their typed error so a caller can tell "this
    // failed" from "we did not even ask"; mc_get_failure_json has the detail,
    // including when the asset will next be probed.
    const char* error_code;
    // The bytes of a result that was never stored - a network-only get, whole
    // or ranged - held in memory instead of a file; `uri` is empty then. NULL
    // otherwise. The caller owns it: read it with mc_body_data / mc_body_size
    // and free it with mc_body_release. Appended last for the Dart mirror (see
    // mc_config_t.negative_cache_json).
    mc_body_t body;
    // 1 when the get failed and a plugin's handler_did_error answered it with
    // another stored entry: cache_key is that entry's and error is NULL. The
    // failure is logged as plugin.fallback_served.
    int from_fallback;
} mc_get_result_t;

// Get options - fromBytes from mc_get_options_init (declared after the struct), or
// set ttl to MC_TTL_UNSET (-1) yourself for server-driven TTL.
typedef struct {
    // Strategy type for this request (see mc_config_t.strategy). NULL/empty =
    // unset: the entry's stored type, then the cache level. An unknown type
    // fails the request with UNKNOWN_STRATEGY.
    const char* strategy;
    const char* strategy_config_json; // one-off options as a JSON object of scalars; NULL = none
    int64_t ttl;                  // seconds; MC_TTL_UNSET (-1) = use server headers, 0 = expire immediately
    const char* cache_key;        // NULL = use url as key
    int ignore_server_headers;    // boolean
    const char** tags;            // array of tag strings, NULL = none
    int tag_count;                // number of tags
    const char** header_keys;     // array of header key strings, NULL = none
    const char** header_values;   // array of header value strings
    int header_count;             // number of header key-value pairs
    // Signs this request's fetch URL in place of mc_config_t.sign_url; NULL =
    // inherit it. See mc_sign_url_fn.
    mc_sign_url_fn sign_url;
    void* sign_url_ctx;
    int pinned;                   // boolean: if 1, pin the entry after get
    int include_query_string;     // -1 = use config default, 0 = false, 1 = true
    const char* retry_config_json; // RetryPolicy JSON override; NULL = use cache policy
    // DownloadPriority for this request. Mirrors the enum in
    // mediacache::download_manager.h: 0=High, 1=Normal, 2=Low, 3=Background.
    // Any value outside that range (including the negative sentinel `-1`)
    // is treated as "not set" → falls through to the C++ default (Normal).
    // Note: `calloc(sizeof(mc_get_options_t))` zero-inits this field to 0
    // which would be **High**, not Normal - host bindings that calloc this
    // struct must overwrite the field explicitly (every binding in the tree
    // does so as of Bucket B5).
    int priority;
    // Persisted request defaults - these mirror the JS `CacheRequestOptions`
    // bucket that gets stored on `entry.requestDefaults` and replayed on
    // future refetches via the 3-tier resolver. Pass NULL/empty to leave a
    // field unset (it falls through to the entry/cache layer at resolve
    // time). Booleans are tristate ints: -1 = unset, 0 = false, 1 = true.
    const char* credentials;      // "include" | "omit" | "same-origin"; NULL = unset
    const char* naming;           // "original" | "uuid"; NULL = unset
    const char* filename;         // explicit storage filename override; NULL = unset
    const char* version;          // version stamp persisted on entry; NULL = unset
    int priority_set;             // 1 = `priority` is explicit (overrides entry-stored)
    // Per-session head-prefetch override for streaming. Consumed only by
    // `mc_create_session_opts` (ignored by mc_get/mc_put). 0 = unset → fall
    // back to the cache-level VideoPrefetchDefaults (mc_config_t.prefetch_*).
    // Explicit bytes win over seconds; both mirror web `cache.stream()`'s
    // prefetchHead. Seconds resolve lazily inside the session (probe + moov).
    int64_t prefetch_bytes;
    int64_t prefetch_seconds;
    // Per-video overrides of the cache-level video shape, same vocabulary and
    // same meaning (mc_video_shape_t; MC_VIDEO_SHAPE_UNSET = inherit) plus the
    // chunk unit (0 = inherit). Consumed only by the streaming and composite
    // entry points. Storage shape and chunk size are frozen once the key's
    // first bytes land; eviction mode can be changed later via
    // mc_set_video_eviction_mode.
    int video_storage_mode;
    int video_eviction_mode;
    int64_t chunk_size_bytes;
    // Per-session sliding fetch-ahead window for streaming, in SECONDS. The
    // amount of video kept buffered AHEAD of the playhead (distinct from the
    // one-shot head warm `prefetch_bytes`/`prefetch_seconds`). Consumed only by
    // `mc_create_session_opts` (ignored by mc_get/mc_put). 0 = unset → default
    // (10s). Converted to ms internally (StreamingConfig.prefetchWindowMs).
    int64_t fetch_ahead_seconds;
    // Optional BYTE range for a slice get(). Both -1 (default) = whole-resource
    // get. When set (to_bytes > from_bytes >= 0), mc_get routes into the
    // composite offset path: it serves the slice from cached bytes, gap-fills
    // missing sub-ranges over a ranged HTTP request, and persists them under the
    // same key (replayable / offline). End is exclusive.
    //
    // Reading the bytes back: call mc_read_blocking(key, from_bytes, to_bytes,
    // ...) - the storage-mode-agnostic offset read (spans segments). The result
    // `uri` is set to the backing data file ONLY for SPARSE storage (bytes sit
    // at [from_bytes, to_bytes) in that file); for SEGMENTED storage it is
    // EMPTY because the bytes live across <data>.seg.N with no contiguous file.
    //
    // For HLS/DASH, seconds→segment ranges stay gated on native manifest
    // parsing; only byte ranges are honoured here for adaptive streams.
    int64_t from_bytes;
    int64_t to_bytes;
    // Optional SECONDS window for a slice get() of a progressive (single-file)
    // MP4. Both -1 (default) = unset. When set (to_seconds > from_seconds
    // >= 0) and no byte range is given, mc_get probes the head, locates+parses
    // the moov, converts the window to bytes (proportional to track duration,
    // mirroring the JS core), then runs the byte path. Read the bytes back via
    // mc_read_blocking using the resolved byte window (or the whole covered
    // span). Unresolvable (non-MP4 / no reachable moov / cache-only miss) →
    // soft miss: the result has an empty `uri` and NULL `error` (the web null).
    // Hosts that calloc this struct must set both to -1 to request "unset".
    double from_seconds;
    double to_seconds;
    // Per-request stale-if-error override. 0 (calloc default) = inherit the
    // cache-level setting; MC_STALE_IF_ERROR_NEVER / MC_STALE_IF_ERROR_UNLIMITED
    // / >0 seconds - see the constants above.
    int64_t stale_if_error;
    // Opaque per-call identity, so that cancelling this request can be told
    // apart from cancelling the key. K concurrent mc_get calls for one key share
    // one transfer; mc_cancel_download_request(cache, key, request_id) withdraws
    // just this caller and aborts the transfer only once the last one has gone.
    // SDKs mint one per handle - any non-zero value unique among that cache's
    // live requests will do. 0 (calloc default) = no identity: the request still
    // holds the download up for as long as it runs, it simply cannot be named in
    // a cancel, which is the right shape for a prefetch.
    uint64_t request_id;
    // Per-request NegativeCacheConfig override (JSON), sparse-merged over the
    // cache-level policy. `{"consult":false}` is the escape hatch behind a
    // user-facing "try again": it bypasses an active suppression window for
    // this one request without erasing the history that justified it. NULL =
    // use the cache policy. Appended, for the reason on mc_config_t's
    // negative_cache_json.
    const char* negative_cache_json;
    // Per-request transport timeouts in ms; 0 (calloc default) = inherit the
    // cache-level value. Same meaning as on mc_config_t.
    int64_t connect_timeout_ms;
    int64_t stall_timeout_ms;
    // Per-request cap on a body held in memory, in bytes; 0 (calloc default) =
    // inherit mc_config_t.max_in_memory_body_bytes.
    int64_t max_in_memory_body_bytes;
} mc_get_options_t;

/* Zeroes the struct and sets ttl to MC_TTL_UNSET. See mc_config_init. */
void mc_get_options_init(mc_get_options_t* options);

mc_get_result_t mc_get(mc_cache_t cache, const char* url, const mc_get_options_t* opts);

/* mc_get_result_t.body accessors. The data pointer stays valid until
 * mc_body_release; releasing NULL is a no-op. */
const uint8_t* mc_body_data(mc_body_t body);
int64_t mc_body_size(mc_body_t body);
void mc_body_release(mc_body_t body);
int mc_has(mc_cache_t cache, const char* cache_key);

/*
 * mc_prefetch - warm N whole files, low priority, fire-and-forget. The C-ABI
 * surface for `MediaCache::prefetch`; every native/hybrid SDK's `prefetch(...)`
 * lowers to this one call with a normalized per-item list.
 *
 * `items` is the canonical shape: each entry is a URL plus its own (nullable)
 * `mc_get_options_t`. A NULL `options` means "inherit shared/cache defaults
 * wholesale". This is the only form that can carry a per-URL `cache_key` - a
 * `cache_key` on `shared_options` is IGNORED (it would collide across URLs).
 *
 * `shared_options` (nullable) is merged into each item, item-wins per field;
 * `tags` are unioned; `priority` defaults to Low when unset on both. Each item
 * runs the full `mc_get` path (idempotent cache-first, real key resolution,
 * honors options) on a background thread. Returns immediately (never blocks on
 * the transfers, never reports per-URL errors). The single-URL and `string[]`
 * sugar lives in each SDK above this ABI (normalize to a 1- or N-element list).
 */
typedef struct {
    const char* url;
    const mc_get_options_t* options; /* nullable → inherit shared/cache defaults */
} mc_prefetch_item_t;

void mc_prefetch(mc_cache_t cache,
                 const mc_prefetch_item_t* items, size_t count,
                 const mc_get_options_t* shared_options /* nullable */);

/*
 * mc_put - insert a fully-formed blob without going through the fetch path.
 * Mirrors `MediaCache::put` on the C++ side and `MediaCache.put` on every
 * other binding.
 *
 * `url` may be NULL or empty for "URL-less" puts. In that case `opts->cache_key`
 * is REQUIRED - the call writes 0 bytes to `cache_key_out` and returns -1 otherwise.
 *
 * `data` / `size` are the bytes to store. May be NULL / 0 to create a metadata-
 * only entry (rare; useful for marking known-empty resources).
 *
 * `opts` is the same `mc_get_options_t` accepted by `mc_get`. The persistable
 * subset (strategy, priority, headers, credentials, retry, ignoreServerHeaders,
 * cacheKey, includeQueryString, naming, tags, pinned, ttl) is stored on the
 * entry as request defaults and replayed on every later refetch via the
 * 3-tier resolver. Pass NULL for engine defaults.
 *
 * Writes the resolved cache key into `cache_key_out` (NUL-terminated, truncated to
 * `key_out_size - 1` bytes). Returns 0 on success, -1 on failure (URL-less
 * put without cache_key, or out-of-memory).
 */
int mc_put(mc_cache_t cache, const char* url, const uint8_t* data, int64_t size,
           const mc_get_options_t* opts, char* cache_key_out, int cache_key_out_size);

/*
 * mc_put_from_path - variant of mc_put that adopts an existing on-disk file
 * rather than accepting bytes in memory. Hot-path optimisation for callers
 * who already have the bytes on disk (downloaded video, exported asset,
 * temp file) - the bytes never enter user-space buffers.
 *
 * `src_path` MUST be an absolute path to a regular file outside of the
 * cache's storage tree.
 *
 * `move`: 1 = `rename(2)` semantics (atomic when same filesystem; falls
 * back to copy + unlink on EXDEV). 0 = leave the source in place and copy.
 *
 * Default storage filename is the basename of `src_path` unless
 * `opts->filename` is set.
 *
 * Same options + key-resolution semantics as `mc_put`. Returns 0 on
 * success, -1 on failure (source missing/unreadable, source-inside-cache,
 * URL-less without cache_key, or write error).
 */
int mc_put_from_path(mc_cache_t cache, const char* url, const char* src_path,
                     int move, const mc_get_options_t* opts,
                     char* cache_key_out, int cache_key_out_size);

// Invalidation
void mc_invalidate(mc_cache_t cache, const char* cache_key);
/*
 * Invalidate `count` known keys in one call. Returns how many of them had an
 * entry, or -1 on error. The bytes go one file at a time - a filesystem
 * offers nothing better - but the index rows all drop under a single lock, so
 * a concurrent reader sees the batch whole rather than halfway through.
 *
 * A NULL entry inside `cache_keys` is skipped rather than being a hard error.
 */
int mc_invalidate_many(mc_cache_t cache, const char** cache_keys, int count);
int mc_invalidate_by_tag(mc_cache_t cache, const char* tag);

/*
 * Invalidation mode for the *_mode variants. HARD (what the plain functions
 * do) deletes the bytes and the row. SOFT keeps the bytes and marks the entry
 * stale, so the next get revalidates, a stale-while-revalidate read serves it
 * once more while it refreshes, and stale-if-error can still fall back to it.
 */
#define MC_INVALIDATE_HARD 0
#define MC_INVALIDATE_SOFT 1
void mc_invalidate_mode(mc_cache_t cache, const char* cache_key, int mode);
int mc_invalidate_many_mode(mc_cache_t cache, const char** cache_keys, int count, int mode);
int mc_invalidate_by_tag_mode(mc_cache_t cache, const char* tag, int mode);
void mc_clear(mc_cache_t cache);

// Revalidation (docs/revalidate-design.md)
#define MC_REVALIDATE_UPDATED      0  // a new body replaced the cached one
#define MC_REVALIDATE_NOT_MODIFIED 1  // 304: the cached bytes stand, freshness renewed
#define MC_REVALIDATE_FAILED       2  // see error / error_code; the old bytes are kept unless the body broke off mid-download
#define MC_REVALIDATE_UNSUPPORTED  3  // partial, video or composite entry; nothing was fetched

/* Strings are valid until the next mc_revalidate on the same thread. */
typedef struct {
    int status;              // MC_REVALIDATE_*
    int64_t size_bytes;      // bytes now cached (UPDATED / NOT_MODIFIED)
    const char* uri;         // stored file, or "" when the bytes are not one file
    const char* error;       // NULL unless FAILED
    // NULL unless FAILED with a stable code: "ENTRY_NOT_FOUND", "NO_SOURCE_URL",
    // "REQUEST_SUPPRESSED", ...
    const char* error_code;
    const char* reason;      // NULL unless UNSUPPORTED: "partial", "video", "composite", "member"
} mc_revalidate_result_t;

/*
 * Fetch the most recent version of a cached entry now, whatever its strategy.
 * Sends the entry's ETag / Last-Modified unless `force` is non-zero, in which
 * case the whole body is downloaded again. Blocks until the fetch settles.
 * Returns 0 and fills `out`, or -1 for a NULL handle, key or `out`.
 */
int mc_revalidate(mc_cache_t cache, const char* cache_key, int force, mc_revalidate_result_t* out);

// Prefetch strategy constants for mc_create_session and mc_config_t.download_mode
#define MC_DOWNLOAD_MODE_PROGRESSIVE  0
#define MC_DOWNLOAD_MODE_FULL         1
#define MC_DOWNLOAD_MODE_DEFAULT     -1  // Use cache-level download_mode

// Streaming. `cache_strategy` is a strategy type; NULL/empty = the cache level.
// A session streams with the strategy's declared streaming behaviour.
mc_session_t mc_create_session(mc_cache_t cache, const char* cache_key, const char* url,
                               int download_mode, const char* cache_strategy);

// Streaming with the full per-request option bundle - makes a streamed video a
// first-class cache entry with the same options as mc_get (ttl/tags/headers/
// credentials/priority/retry/sign_url/etc), plus the per-video shape
// overrides (`options->video_storage_mode` / `video_eviction_mode` /
// `chunk_size_bytes`). `options` may be NULL (equivalent to mc_create_session).
// `options->strategy` wins over `cache_strategy` when set.
mc_session_t mc_create_session_opts(mc_cache_t cache, const char* cache_key, const char* url,
                                    int download_mode, const char* cache_strategy,
                                    const mc_get_options_t* options);
void mc_destroy_session(mc_session_t session);
// Blocking read of what the cache holds for `cache_key`. Never a network-only
// session's bytes: a player reads its own session with mc_session_read_blocking.
int mc_read_blocking(mc_cache_t cache, const char* cache_key, int64_t fromBytes, int64_t toBytes,
                     uint8_t* buffer, size_t buffer_size);
// A player's blocking read of what `session` streams: a network-only session's
// bytes come from its memory buffer, any other session's from the cache (as
// mc_read_blocking on its key). Returns bytes copied, or -1 on timeout.
int mc_session_read_blocking(mc_cache_t cache, mc_session_t session, int64_t fromBytes,
                             int64_t toBytes, uint8_t* buffer, size_t buffer_size);
// The session's resource size in bytes, -1 while unknown.
int64_t mc_session_total_size(mc_session_t session);
void mc_request_range(mc_session_t session, int64_t fromBytes, int64_t toBytes);
void mc_session_player_idle(mc_session_t session);

// Issue a seconds-based prefetch on the given session. Uses the session's
// currently-known total size and first-track duration/timescale to compute a
// byte target, then calls requestRange(0, bytes) internally. Returns the byte
// count actually requested, or 0 if metadata isn't yet known (caller should
// retry after a probe or fall back to prefetch_bytes).
int64_t mc_session_prefetch_seconds(mc_session_t session, int64_t seconds);

// Feed-style prefetch (native analogue of web `cache.stream()` without
// `attach()`): registers `cache_key` as a first-class cache entry and warms just its
// head - `prefetch_bytes` (preferred) or `prefetch_seconds` of the fromBytes - then
// forgets it. No session handle is returned; the warm continues in the
// background and a later `mc_create_session*`/player for the same key resumes
// from the cached head. Always creates the cache entry (never orphaned bytes);
// it differs from `mc_create_session_opts` only in that it auto-releases the
// session once the head-warm is in flight.
//
// `options` may be NULL. `prefetch_bytes`/`prefetch_seconds` override anything
// on `options`; 0/0 with no cache-level default = register + cheap probe only.
// The `options->video_*` shape overrides apply as in `mc_create_session_opts`.
//
// `variant_preference`/`max_bitrate` mirror `mc_warm_video_section`
// (`MC_VARIANT_HIGHEST`/`LOWEST`/`BITRATE_CAP`, bits/sec ceiling). For an
// adaptive (`.m3u8`/`.mpd`) `url` the prefetch warms the selected rendition's
// head window (`prefetch_seconds`, or the whole video when 0) via the member
// store, so the pre-warmed rendition matches the player's ABR cap. Ignored for
// progressive URLs. Pass `MC_VARIANT_HIGHEST` / `-1` for the default (uncapped).
void mc_prefetch_stream(mc_cache_t cache, const char* cache_key, const char* url,
                        int64_t prefetch_bytes, int64_t prefetch_seconds,
                        const mc_get_options_t* options,
                        int variant_preference, int64_t max_bitrate);

// Returns the total file size for a given key, or -1 if unknown/not found.
int64_t mc_get_total_size(mc_cache_t cache, const char* cache_key);

// Buffered ranges - returns count written; each range is [out_ranges[i*2], out_ranges[i*2+1])
int mc_get_buffered_ranges(mc_cache_t cache, const char* cache_key,
                           int64_t* out_ranges, int max_ranges);

// Downloads
void mc_enqueue_download(mc_cache_t cache, const char* cache_key, const char* url,
                         int64_t from_bytes, int64_t to_bytes, int priority);
// Stop the download for `cache_key` outright: the transfer is aborted and its partial
// bytes discarded even if other mc_get callers were sharing it, and they receive
// a cancelled result. The imperative form - a statement about the download.
void mc_cancel_download(mc_cache_t cache, const char* cache_key);

// Withdraw one caller's interest, identified by the `request_id` it passed in
// its mc_get_options_t, and stop the download only if nobody else wants it. This
// is what an SDK's handle.cancel() should call: closing one screen must not
// abandon the same asset for the other places still waiting on it. A request_id
// of 0, an unrecognised id with nothing else registered, or a key with no
// registered callers all behave as mc_cancel_download. `DownloadCancelled` is
// emitted only when the transfer actually stops.
void mc_cancel_download_request(mc_cache_t cache, const char* cache_key, uint64_t request_id);

// Stats
typedef struct {
    int64_t total_size_bytes;
    int64_t max_size_bytes;
    int entry_count;
    int active_downloads;
    int queued_downloads;
} mc_stats_t;

mc_stats_t mc_get_stats(mc_cache_t cache);

/* Cache-level fetch-ahead default (VideoPrefetchDefaults.bufferAheadMs, ms).
   Lets a platform player honor a cache-configured fetchAheadSeconds when a
   per-session override isn't supplied. Built-in default is 10000 (10s). */
int64_t mc_get_fetch_ahead_ms(mc_cache_t cache);

// Metrics
typedef struct {
    int64_t total_requests;
    int64_t cache_hits;
    int64_t cache_misses;
    double hit_rate;
    int64_t total_bytes_downloaded;
    int64_t total_bytes_served_from_cache;
    int64_t bandwidth_saved;
    double bandwidth_saved_percent;
    double avg_cache_latency_ms;
    double avg_network_latency_ms;
    int64_t total_errors;
    int64_t failed_downloads;
    int active_downloads;
    int completed_downloads;
    int64_t total_retries;
    int queued_downloads;
    /* Requests the negative cache answered from a remembered failure - the
       origin round-trips it saved. 0 while negative caching is disabled. */
    int64_t suppressed_requests;
    /* Failure records currently held. */
    int64_t active_failures;
} mc_metrics_t;

mc_metrics_t mc_get_metrics(mc_cache_t cache);
void mc_reset_metrics(mc_cache_t cache);

/* Negative cache (docs/negative-caching-design.md).

   `mc_get_failure_json` returns the FailureRecord for `url_or_cache_key` as JSON, or
   NULL when nothing is remembered about it. Suppression is invisible by
   construction - no request leaves and no server answers - so this is how a UI
   explains itself: `suppressUntil` turns a dead icon into "unavailable,
   retrying in 2 min". The result is owned by the caller - release it with
   `mc_free_string`.

   `mc_clear_failure` forgets one key's failures so the next request goes to the
   network whatever the window said (the "try again" button); returns 1 if there
   was something to forget. `mc_clear_failures` forgets them all and returns how
   many were dropped. Both accept a URL or a cache key. */
char* mc_get_failure_json(mc_cache_t cache, const char* url_or_cache_key);
int mc_clear_failure(mc_cache_t cache, const char* url_or_cache_key);
int mc_clear_failures(mc_cache_t cache);

/* Release a string this library allocated and handed over. NULL-safe. */
void mc_free_string(char* s);

// Audit
typedef struct {
    const char* cache_key;
    const char* url;
    int64_t total_size;
    int64_t cached_bytes;
    int complete;
    int64_t created_at;
    int64_t last_accessed_at;
    int64_t expires_at;
    int pinned;           // boolean: 1 if pinned
    int64_t chunk_index;              // -1 if not a chunk
    int chunk_count;                  // total expected chunks (on parent entries)
    int cached_chunk_count;           // currently cached chunks (on parent entries)
    const char* video_eviction_mode;  // "whole" or "chunk" (on parent entries)
    const char* filename;             // actual filename in storage

    // Persisted request defaults (mirror of CacheEntry.requestDefaults). All
    // optional - NULL / sentinel means "unset" and the field falls through
    // to cache-level config at resolve time. These are populated by mc_put
    // and by mc_get (last-wins).
    const char* strategy;             // strategy type or NULL
    int priority_default;             // 0..3; -1 = unset
    int ignore_server_headers;        // -1 unset, 0 false, 1 true
    int include_query_string;         // -1 unset, 0 false, 1 true
    int refetchable;                  // 1 if entry has a stored refetch URL, 0 otherwise
    const char* credentials;          // "include"/"omit"/"same-origin" or NULL
    const char* naming;               // "original"/"uuid" or NULL
    const char* version;              // version stamp or NULL
    const char* retry_config_json;    // serialized RetryPolicy; NULL = unset
    const char* request_headers_json; // serialized {k:v} map; NULL = none
    const char* tags_json;            // serialized array of strings; NULL = none
} mc_entry_t;

int mc_list_all(mc_cache_t cache, mc_entry_t* entries, int max_entries);
int mc_entry_count(mc_cache_t cache);
int mc_get_entry(mc_cache_t cache, const char* cache_key, mc_entry_t* entry);

// Sync
typedef struct {
    int orphaned_entries;
    int orphaned_files;
    int removed_files;
    // Rows whose byte accounting disagreed with the disk and was corrected. The
    // quiet majority of a healthy sync's work, and previously unreachable from C.
    int repaired_entries;
} mc_sync_result_t;

/*
 * Reconcile the index against the disk, on the calling thread.
 *
 * Unlike the automatic passes, this one drops rows whose bytes are gone whatever
 * remove_orphans says: the caller has picked the moment, so there is no
 * in-flight write to mistake for a dead row.
 *
 * remove_orphans is three-state: negative means "use the cache's configured
 * sync_remove_orphaned_files", 0 forces off, 1 forces on. A binding whose host
 * passed nil should forward a negative rather than guessing, so that a host who
 * configured deletion still gets it from a bare sync().
 */
mc_sync_result_t mc_sync(mc_cache_t cache, int remove_orphans);

/*
 * Block until the automatic startup pass has finished, up to
 * timeout_ms. Returns 1 if it completed, 0 if it timed out or none was
 * configured. mc_create deliberately returns before the pass is done, so this is
 * the only way to observe it.
 */
int mc_wait_for_startup_sync(mc_cache_t cache, int64_t timeout_ms);

// Connectivity - one online/offline state, shared by every cache it is passed
// to as mc_config_t.connectivity. Each cache keeps its own reference, so the
// handle may be destroyed before or after the caches; destroying it only
// drops the host's reference. mc_set_online reaches every cache still using
// it. Starts online.
mc_connectivity_t mc_create_connectivity_observer(void);
void mc_destroy_connectivity_observer(mc_connectivity_t observer);
void mc_set_online(mc_connectivity_t observer, int online);

// Tee buffer - resize the in-memory sliding window for a cache key.
// Compute an ideal capacity from video totalSize (bytes) and duration (ms).
size_t mc_compute_tee_capacity(int64_t total_size, double duration_ms);
// Resize the tee buffer for a specific key (auto-clamped to [512KB, 32MB]).
void mc_resize_tee(mc_cache_t cache, const char* cache_key, size_t capacity);

/**
 * Flush coalesced index changes to the backing store now - the explicit
 * lifecycle durability point (index-persistence design §5.6). Call from the
 * app's own lifecycle callbacks (onPause / didEnterBackground); clean shutdown
 * already flushes on destroy.
 */
void mc_flush_index(mc_cache_t cache);

// Sweep & Activity
void mc_mark_active(mc_cache_t cache);
int mc_run_proactive_sweep(mc_cache_t cache);
int mc_run_idle_sweep(mc_cache_t cache);
int mc_run_background_sweep(mc_cache_t cache);

/**
 * Push a storage-pressure check (storage-pressure design §2.2).
 * `device_free_bytes` = free space on the volume holding the cache, as
 * measured by the platform; pass a NEGATIVE value to have the cache measure
 * it itself via the installed provider (std::filesystem::space(base_path) by
 * default). `signalled` = 1 when the OS itself flagged low storage (e.g.
 * Android ACTION_DEVICE_STORAGE_LOW) - bypasses the configured thresholdBytes
 * gate. Returns bytes evicted. No-op (returns 0) unless
 * storage_pressure_enabled.
 */
int64_t mc_check_storage_pressure(mc_cache_t cache, int64_t device_free_bytes,
                                  int signalled);

/**
 * Replace the free-space probe behind the storage-pressure poll and
 * mc_check_storage_pressure(cache, -1, ...) - Android's
 * StorageManager.getAllocatableBytes, say, which counts space the OS can
 * reclaim. It runs on the background thread, so it must answer quickly and
 * must not call back into the cache. A negative answer reads as unknown: no
 * pressure. NULL restores the default, std::filesystem::space(base_path).
 */
void mc_set_device_free_bytes_provider(mc_cache_t cache, int64_t (*provider)(void* ctx),
                                       void* ctx);

// Cancel every in-flight + queued download owned by this cache.
void mc_cancel_all_downloads(mc_cache_t cache);

// Pin / Unpin - pinned entries survive eviction policies and sweeps (only TTL removes them)
void mc_pin(mc_cache_t cache, const char* cache_key);
void mc_unpin(mc_cache_t cache, const char* cache_key);

// Video shape
// Change what eviction reclaims for an existing video entry. Returns 0 when
// the entry is missing, or when MC_VIDEO_SHAPE_CHUNK is asked for on an entry
// whose bytes are stored whole - the storage shape is fixed at first write, so
// chunk eviction there would advertise reclaim it cannot deliver.
int mc_set_video_eviction_mode(mc_cache_t cache, const char* cache_key, int mode);
int mc_list_chunks(mc_cache_t cache, const char* cache_key, mc_entry_t* entries, int max_entries);

// ───────────────────────── Composite / members ───────────────────────
//
// Layer-2 "one cache entry, many parts" primitive - the native mirror of the
// web `cache.composite(parentCacheKey).members()` surface (see composite_store.h and
// the JS `composite.ts`). Members are id-addressed sub-resources of a single
// parent key; presence is derived from the parent's byte coverage, so evicting
// a member's bytes simply flips it to `present:false`. Bytes cross the boundary
// exactly like `mc_put`/`mc_get` (the "no buffers across the bridge" rule
// applies only to plugins, not the data path).

typedef struct {
    const char* id;   // valid until the next mc_composite_list_members call
    int64_t offset;   // byte offset of the member's slot within the parent
    int64_t len;      // member byte length
    int present;      // 1 if the parent's RangeMap fully covers the slot
} mc_member_t;

// Append or re-write a member's bytes. First write of `member_id` (or a size
// change) allocates a fresh appended slot; same-size re-writes reuse it. The
// allocate→persist→write is serialised per parent so concurrent writes can't
// collide on the append cursor. `ttl_sec`: per-member TTL in seconds; -1 =
// unset (matches MC_TTL_UNSET).
void mc_composite_write_member(mc_cache_t cache, const char* parent_cache_key,
                               const char* member_id, const uint8_t* data,
                               int64_t size, int64_t ttl_sec);

// Copy a member's bytes into `buffer` (up to `buffer_size`). Returns bytes
// copied, or -1 if the member is unknown or its bytes aren't fully present.
int mc_composite_read_member(mc_cache_t cache, const char* parent_cache_key,
                             const char* member_id, uint8_t* buffer,
                             size_t buffer_size);

// 1 if the member is known AND fully present (RangeMap covers its slot), else 0.
int mc_composite_has_member(mc_cache_t cache, const char* parent_cache_key,
                            const char* member_id);

// List all known members (with derived presence). Returns the count written
// (<= max). `out[i].id` points into a thread-local buffer valid until the next
// call on this thread.
int mc_composite_list_members(mc_cache_t cache, const char* parent_cache_key,
                              mc_member_t* out, int max);

// Drop a member's bytes (keeps the slot; member becomes present:false). In
// Segmented storage this reclaims real disk for the now-empty segments.
void mc_composite_evict_member(mc_cache_t cache, const char* parent_cache_key,
                               const char* member_id);

// Build the shared byte-range member-id convention (`"<url>#<fromBytes>-<toBytes>"`)
// into `buffer`. Returns the full length that would be written (excluding the
// NUL), like snprintf - so callers can detect truncation.
int mc_composite_byte_range_member_id(const char* url, int64_t fromBytes,
                                      int64_t toBytes, char* buffer,
                                      size_t buffer_size);

// ─── Layer-1 offset-addressed chunks (the native mirror of the web
//     `composite(parentCacheKey)` Layer-1 `writeChunk`/`readChunk`/`ranges`/
//     `evictChunk`). These operate directly on the parent key's RangeStore
//     coverage - offsets are caller-chosen (unlike Layer-2 members, whose
//     offsets are auto-allocated). Composite entries live in the RangeStore
//     (not the CacheIndex), matching `mc_composite_write_member`. Bytes cross
//     the boundary like mc_put/mc_get.

// Write `size` bytes at `offset` under `cache_key` (half-open slot `[offset, offset+
// size)`), then persist the range manifest. No-op on bad args.
void mc_composite_write_chunk(mc_cache_t cache, const char* cache_key, int64_t offset,
                              const uint8_t* data, int64_t size);

// Copy up to `buffer_size` bytes of the `[offset, offset+length)` slot into
// `buffer`. Returns bytes copied, or -1 if the slot isn't fully present /
// on bad args. Non-blocking present-or-(-1) read (matches the web composite
// `readChunk`); does NOT wait for an in-flight streaming download like
// `mc_read_blocking` does.
int mc_composite_read_chunk(mc_cache_t cache, const char* cache_key, int64_t offset,
                            int64_t length, uint8_t* buffer, size_t buffer_size);

// Write the cached byte ranges for `cache_key` into `out_ranges` as [fromBytes,toBytes)
// pairs (out_ranges must hold 2*max_ranges int64_t). Returns the pair count
// written. (Equivalent to `mc_get_buffered_ranges`.)
int mc_composite_get_ranges(mc_cache_t cache, const char* cache_key,
                            int64_t* out_ranges, int max_ranges);

// Drop the bytes in the `[offset, offset+length)` slot (reclaims real disk in
// Segmented storage), then persist the range manifest. No-op on bad args.
void mc_composite_evict_chunk(mc_cache_t cache, const char* cache_key, int64_t offset,
                              int64_t length);

// ─────────────────── Layer-2 VideoMemberStore (per video) ──────────────────
//
// Stateful per-video helper over the composite primitives - the native mirror of
// the web `VideoMemberStore` (packages/media-cache/src/video/video-member-store.ts).
// ONE handle per video (per manifest parent key): it captures the parent key from
// the first manifest/segment request and serves / writes every other request as a
// member under that single composite entry, so a section warmed by `get({range})`
// and a section played by the player share storage and replay offline. Wraps the
// signed-URL lifecycle (resolve-once / reuse-until-expiry / one re-resolve on a
// stale-signature 401/403), persisted to a `:signed-urls` sidecar. Bytes cross the
// boundary like mc_put/mc_get.
//
// The handle borrows the cache's composite/range storage + HTTP client, so it MUST
// be destroyed (mc_video_member_destroy) before its mc_cache_t.

typedef void* mc_video_member_t;

// Member class - drives per-class TTL. Matches mediacache::MemberKind.
typedef enum {
    MC_MEMBER_MANIFEST = 0,
    MC_MEMBER_SEGMENT  = 1,
    MC_MEMBER_KEY      = 2,
} mc_member_kind_t;

typedef struct {
    // Strategy type whose streaming behaviour gates member reads, writes and
    // fetches; NULL/empty = the cache level.
    const char* strategy;
    int64_t manifest_ttl_sec;   // per-class TTL; MC_TTL_UNSET (-1) = unset, 0 = expire immediately
    int64_t segment_ttl_sec;
    int64_t key_ttl_sec;
    const char** header_keys;   // headers sent with every member fetch
    const char** header_values; // parallel to header_keys
    int header_count;
    int include_query_string;   // 0/1
    // Adaptive members are always chunk-stored - the manifest has already split
    // them into separate objects at its own sizes - so storage is not a choice
    // here and only the eviction unit crosses over. mc_video_shape_t; 0 = unset
    // (inherit the cache-level videoEvictionMode).
    int video_eviction_mode;
    int64_t chunk_size_bytes;   // 0 = inherit the cache-level chunkSizeBytes
    const char* format;         // "hls" | "dash" | NULL (informational)
    // Signs member fetch URLs; NULL = inherit mc_config_t.sign_url (per-call >
    // member-store > cache config). Called with the member URL. See
    // mc_sign_url_fn.
    mc_sign_url_fn sign_url;
    void* sign_url_ctx;

    // ── Parent-entry request defaults (mirror mc_get_options_t) ─────────
    // Applied to the single parent CacheEntry when the first member lands, so
    // the video obeys the same TTL / tag / pin / priority / retry / credentials
    // rules as mc_get(). Inheritance is the same 3-tier model (per-call > entry
    // > cache config). Leave a field at its unset value to inherit - which for
    // ttl_sec is MC_TTL_UNSET, not 0 (mc_video_member_config_init sets it).
    int64_t ttl_sec;            // parent-entry TTL; MC_TTL_UNSET (-1) = inherit, 0 = expire immediately
    const char** tags;          // tags stamped on the parent entry
    int tag_count;
    int pinned;                 // 0/1 - pin the parent entry (survives eviction)
    int priority;               // DownloadPriority 0..3, or <0 = unset
    int priority_set;           // explicit-set flag (see mc_get_options_t)
    const char* credentials;    // "include" | "omit" | "same-origin" | NULL
    int ignore_server_headers;  // tristate: -1 unset, 0 false, 1 true
    const char* retry_config_json;  // partial retry override (JSON) or NULL
    const char* version;        // content version stamp on the parent entry; NULL = unset
    // Explicit composite parent identity (the "cache key"). NULL/empty → derive
    // the parent key from the first manifest/segment URL via normalizeUrl
    // (legacy). Non-empty → use verbatim so distinct manifest/segment URLs group
    // under one video entry; the URLs are still used for fetches + member ids.
    const char* cache_key;
    // Member-fetch transport timeouts in ms; 0 = inherit the cache-level value.
    int64_t connect_timeout_ms;
    int64_t stall_timeout_ms;
} mc_video_member_config_t;

/* Zeroes the struct and sets all four TTLs to MC_TTL_UNSET. See mc_config_init. */
void mc_video_member_config_init(mc_video_member_config_t* config);

// Create / destroy a per-video member store bound to `cache`. Returns NULL on
// bad args. Destroy before the owning mc_cache_t.
mc_video_member_t mc_video_member_create(mc_cache_t cache,
                                         const mc_video_member_config_t* config);
void mc_video_member_destroy(mc_video_member_t vms);

// Note a request so the parent key / master manifest can be established. The
// first manifest seen becomes the master (its bytes map to "manifest"); the
// parent key is taken from the first request of any kind.
void mc_video_member_note(mc_video_member_t vms, const char* url, int is_manifest);

// Resolved parent key (empty until the first note/fetch). Returns the full length
// excluding the NUL, like snprintf - detect truncation when the return > buffer_size.
int mc_video_member_parent_cache_key(mc_video_member_t vms, char* buffer, size_t buffer_size);

// Member id for `url` (+ optional byte range). Pass from_bytes < 0 for "no
// range"; to_bytes < 0 with from_bytes >= 0 means an open-ended range
// ("#fromBytes-"). Master manifest → "manifest". Returns full length excl. NUL,
// snprintf-style.
int mc_video_member_id(mc_video_member_t vms, const char* url,
                       int64_t from_bytes, int64_t to_bytes,
                       char* buffer, size_t buffer_size);

// Read a member from cache honouring strategy (network-first/-only never read).
// from_bytes < 0 = whole member. Copies up to buffer_size bytes; returns the
// member's FULL byte length (so the caller can size the buffer and re-read), or
// -1 on a miss / strategy gate.
int mc_video_member_read(mc_video_member_t vms, const char* url,
                         int64_t from_bytes, int64_t to_bytes,
                         uint8_t* buffer, size_t buffer_size);

// Persist `data` as a member (no-op for cache-only strategy). from_bytes < 0 =
// whole member (otherwise a `#fromBytes-toBytes` / `#fromBytes-` sub-range slot).
void mc_video_member_write(mc_video_member_t vms, const char* url,
                           const uint8_t* data, int64_t size, mc_member_kind_t kind,
                           int64_t from_bytes, int64_t to_bytes);

// Read-or-fetch a member honouring strategy: cache-first serves a present member;
// cache-only fails (-1) on a miss; network-first/-only fetch first (network-first
// falls back to cache on a network error). Re-signs + retries once on a 401/403;
// fetched bytes are written back as a member. Copies up to buffer_size bytes;
// returns the member's FULL length - if it exceeds buffer_size the bytes are
// already cached, so re-read with mc_video_member_read (no second fetch). Returns
// -1 on error / cache-only miss / no HTTP client configured.
int mc_video_member_fetch_through(mc_video_member_t vms, const char* url,
                                  mc_member_kind_t kind,
                                  int64_t from_bytes, int64_t to_bytes,
                                  uint8_t* buffer, size_t buffer_size);

// Mint the network fetch URL via the resolver (reuse-until-expiry). force_refresh
// re-resolves after an auth failure. Returns `url` unchanged when no resolver is
// configured. Writes the signed URL into `buffer`; returns its full length excl.
// the NUL, snprintf-style.
int mc_video_member_sign_url(mc_video_member_t vms, const char* url,
                             int force_refresh, char* buffer, size_t buffer_size);

// Drop any cached signed URL for `url` so the next sign re-resolves.
void mc_video_member_invalidate_signed_url(mc_video_member_t vms, const char* url);

// Which rendition mc_warm_video_section materialises - the boundary-safe subset
// of the web `VariantSelector` (the JS predicate form stays web-only).
typedef enum {
    MC_VARIANT_HIGHEST = 0,     // highest bitrate (default; web "auto")
    MC_VARIANT_LOWEST = 1,      // lowest bitrate (smallest offline footprint)
    MC_VARIANT_BITRATE_CAP = 2, // highest variant at or below max_bitrate (else lowest)
} mc_variant_preference_t;

// Warm a time SECTION of an HLS/DASH video into the single composite entry that
// `vms` owns - the native mirror of the web get()/prefetch() composite path.
// Fetches+caches the master manifest (note()s the parent key), picks a
// variant/representation per `variant_preference` (+ `max_bitrate` ceiling when
// MC_VARIANT_BITRATE_CAP), windows its segments to [from_sec, to_sec) (snapping
// outward to whole segments; from_sec < 0 OR to_sec <= from_sec warms the whole
// video), and fetch-throughs the init/map, each distinct AES key, and the
// windowed segments as members. Best-effort: a single failed segment is counted,
// not fatal. Bytes never leave native - a later player / mc_get({range}) for the
// same video reuses these members. `max_bitrate` is ignored unless
// `variant_preference == MC_VARIANT_BITRATE_CAP` (pass -1 / 0 otherwise).
//
// Returns 0 on success (including a soft miss: unreachable / non-manifest URL →
// 0 warmed, no error) or -1 on bad arguments. `out_members_warmed` /
// `out_members_failed` receive the per-class tallies when non-NULL.
int mc_warm_video_section(mc_cache_t cache, mc_video_member_t vms,
                          const char* manifest_url, double from_sec,
                          double to_sec, int variant_preference,
                          int64_t max_bitrate, int* out_members_warmed,
                          int* out_members_failed);

// Events
//
// The complete `CacheEvent` surfaced across the C ABI so every binding shares
// one lossless path. `reason` is NULL when empty. For `CacheProgress`
// (event_type 17): `bytes_received` = cachedBytes, `total_bytes` = totalSize,
// `percent` = 0..100, and `[from_bytes, from_bytes+range_length)` is the
// range that just changed. `cache_key` is valid only for the callback's duration.
typedef struct {
    int event_type;
    const char* cache_key;
    int64_t size_bytes;
    double percent;
    const char* reason;      // NULL when empty
    int64_t freed_bytes;
    int64_t bytes_received;
    int64_t total_bytes;     // 0 = unknown
    int64_t from_bytes;
    int64_t range_length;
    // Negative cache (event_type 18 FetchSuppressed / 19 FailureRemembered /
    // 20 FailureCleared). `reason` carries the failure's discriminant and
    // `http_status` is 0 for a transport failure. `suppress_until` is 0 on a
    // FailureRemembered that is still only *counting* - the status has an
    // `after` threshold this failure has not reached, so nothing is suppressed
    // yet. Appended, for the reason on `mc_config_t`'s last field.
    int http_status;
    int consecutive_failures;
    int64_t suppress_until;
} mc_event_t;

typedef void (*mc_event_callback_t)(const mc_event_t* ev, void* user_data);

// Subscribe to all events of `event_type`. Returns a listener id (>0) for
// `mc_remove_event`, or -1 on error. Listeners are scoped to `cache` and are
// automatically dropped on `mc_destroy` (no dangling callbacks / UAF).
int mc_on_event(mc_cache_t cache, int event_type,
                mc_event_callback_t callback, void* user_data);

// As above, but scoped to a single `cache_key` (native per-key fan-out; no
// client-side filtering needed). Used by video views subscribing to
// `CacheProgress` for the resource they render.
int mc_on_event_for_cache_key(mc_cache_t cache, int event_type, const char* cache_key,
                        mc_event_callback_t callback, void* user_data);

// Owned-delivery variant for *asynchronous* consumers where the callback runs
// later, on a different thread than the emit (e.g. a Dart FFI
// `NativeCallable.listener`, which marshals the call onto the isolate event
// loop). With `mc_on_event`, `ev` (and its `cache_key`/`reason` strings) is valid
// only for the callback's synchronous duration - an async consumer would read
// freed memory. Here the core instead hands the callback a **heap-allocated,
// deep-copied** `mc_event_t` (strings owned too) that the callback MUST release
// with `mc_event_free` once it has consumed it. Same return value, cache
// scoping and `mc_destroy`/`mc_remove_event` lifetime as `mc_on_event`.
int mc_on_event_owned(mc_cache_t cache, int event_type,
                      mc_event_callback_t callback, void* user_data);

// Frees an owned `mc_event_t` delivered to an `mc_on_event_owned` callback
// (releases the deep-copied `cache_key`/`reason` strings and the struct). NULL-safe.
void mc_event_free(mc_event_t* ev);

void mc_remove_event(mc_cache_t cache, int listener_id);

// ─────────────────── Subscription-driven progress cadence ────────────────
//
// Retune the *producer* cadence of a high-frequency progress event from the
// subscription layer (design §10). The JS/host layer owns the ref-count and
// computes the min `everyMs` across all live subscribers of a key, then pushes
// the resolved value here; the core coalescer emits at that rate (relaxing to
// the configured default once `mc_clear_progress_cadence` is called).
//
//   kind        : 0 = downloadProgress, 1 = cacheProgress
//   key         : cache key, or "*" for a global floor across all keys
//   interval_ms : resolved emit interval in ms; -1 = inherit the config default
//   min_bytes   : resolved min byte advance; -1 = inherit the config default
//
// Only the two producer-gated progress events have a cadence to retune; calls
// for any other event are meaningless. Thread-safe; NULL/invalid cache is a
// no-op.
void mc_set_progress_cadence(mc_cache_t cache, int kind, const char* cache_key,
                             int interval_ms, int64_t min_bytes);
void mc_clear_progress_cadence(mc_cache_t cache, int kind, const char* cache_key);

// ───────────────────────── Cache Plugins ─────────────────────────────
//
// A plugin observes and steers every get: it can refuse a request, rewrite
// its cache key, verify bytes as they are stored or served, veto evictions
// and answer a failure with another stored entry. Write it in C++
// (mediacache::CachePlugin, cache_plugin.h, registered with
// registerCachePluginFactory) or in C (mc_cache_plugin_vtable_t,
// mediacache_ext.h). Either way hosts select it by type name, and hook calls
// never cross a language bridge: only the name and a scalar config do, once.
// mc_cache_plugin_create builds a handle for mc_config_t.plugins.

// ───────────────────────── Cache Strategies ──────────────────────────
//
// Same story: a custom strategy is a C++ mediacache::ICacheStrategy whose
// factory the app registers from its native target
// (mediacache::registerCacheStrategyFactory, see cache_strategy.h). Hosts
// then name it by type in mc_config_t.strategy / strategies_json and
// mc_get_options_t.strategy.

// 1 if `type` is a built-in or has a registered factory, else 0.
int mc_is_known_strategy_type(const char* type);

// The cache-level strategy type the cache resolved its config to (an unknown
// configured type reads as "cache-first"). Returns the full length excluding
// the NUL, like snprintf - detect truncation when the return >= buffer_size.
int mc_get_strategy(mc_cache_t cache, char* buffer, size_t buffer_size);

#ifdef __cplusplus
}
#endif
#endif // MEDIACACHE_H
