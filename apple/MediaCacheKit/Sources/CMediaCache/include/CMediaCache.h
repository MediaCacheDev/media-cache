#ifndef CMEDIACACHE_H
#define CMEDIACACHE_H

#include <stdint.h>
#include <stddef.h>

#ifdef __OBJC__
#import "MCNativeCache.h"
#import "MCPaths.h"
#endif

#ifdef __cplusplus
extern "C" {
#endif

#if defined(__clang__)
#pragma clang assume_nonnull begin
#endif

/* Opaque handles */
typedef void* mc_cache_t;
typedef void* mc_session_t;

/*
 * Retry configuration is expressed as a JSON string and applied identically at
 * the cache level (mc_config_t.retry_config_json) and per-request level
 * (mc_get_options_t.retry_config_json). The C API sparse-merges the two per
 * lane so partial per-request overrides fall back to cache-level values.
 *
 * Two independent lanes (all fields optional; defaults match retry_policy.h):
 *   {
 *     "http": {                          // completed responses with a
 *       "enabled": false,                // retryable error status. OFF by default.
 *       "maxRetries": 3,
 *       "backoff": "exponential",        // "fixed" | "exponential" | "linear"
 *       "backoffDelayMs": 1000,
 *       "maxBackoffDelayMs": 60000,
 *       "backoffJitter": 0.2,
 *       "perStatusCode": {
 *         "429": { "retry": true, "backoffMs": 5000, "maxRetries": 10 },
 *         "500": { "retry": false }
 *       }
 *     },
 *     "transport": {                     // requests that never completed
 *       "enabled": true,                 // (offline/DNS/timeout). ON by default.
 *       "maxRetries": 3,                 // -1 = unbounded, 0 = none
 *       "waitForReconnect": true,        // park on `online` event between retries
 *       "reconnectWaitMs": -1,           // -1 = unbounded
 *       "backoff": "exponential",
 *       "backoffDelayMs": 1000,
 *       "maxBackoffDelayMs": 60000,
 *       "backoffJitter": 0.2
 *     }
 *   }
 *
 * Pass NULL (or empty string) to use engine defaults.
 */

/* Eviction policy constants */
#define MC_EVICTION_LRU    0
#define MC_EVICTION_LFU    1
#define MC_EVICTION_DECAY  2

/* TTL, in seconds. Three states:
     MC_TTL_UNSET (-1)  not specified - cache default, then Cache-Control /
                        Expires, then no expiry. Any other negative reads the
                        same way.
     0                  expire immediately: written, servable while stale, but
                        every read revalidates. Not a way to avoid caching -
                        use MC_NETWORK_ONLY for that.
     > 0                an explicit lifetime; server headers are ignored.

   0 being a real value is why zero-initialising a config is not neutral here.
   Start from mc_config_init / mc_get_options_init below. */
#define MC_TTL_UNSET (-1)

/* Cache config - start from mc_config_init (declared after the struct). */
typedef struct {
    const char* base_path;
    int64_t max_size_bytes;       /* 0 = use default (500MB) */
    const char* _Nullable strategy;             /* strategy type; NULL = cache-first */
    const char* _Nullable strategy_config_json; /* JSON object of scalars; NULL = none */
    const char* _Nullable strategies_json;      /* [{"type": …, …scalars}]; NULL = none */
    int64_t ttl;          /* seconds; MC_TTL_UNSET (-1) = use server headers, 0 = expire immediately */
    int max_concurrent_downloads; /* 0 = use default (6) */
    int64_t cleanup_interval_ms;  /* 0 = use default (3600000) */
    int debug;                    /* boolean */
    void* _Nullable http;          /* shared_ptr<PlatformHttp>* or NULL */
    const char* _Nullable retry_config_json; /* RetryPolicy JSON; NULL = engine defaults */
    void* _Nullable connectivity;  /* ConnectivityObserver* or NULL */
    int eviction_policy;          /* MC_EVICTION_* (0=LRU, 1=LFU, 2=Decay); default Decay */
    int64_t decay_half_life_ms;   /* 0 = use default (604800000 = 7 days) */
    double size_weight;           /* decay policy size weight (default 0.0) */
    double age_weight;            /* decay policy age weight (default 0.0) */
    void* _Nullable custom_eviction_policy; /* Opaque handle from mc_create_custom_eviction_policy(), or NULL
                                     to use the built-in eviction_policy int above. */

    /* Proactive sweep */
    int proactive_sweep_enabled;           /* boolean */
    double proactive_sweep_target_pct;     /* 0-100, default 50 */
    double proactive_sweep_interval_hours; /* default 24 */

    /* Idle cache decay */
    int idle_decay_enabled;                /* boolean */
    double idle_decay_half_life_days;      /* default 7 */
    int64_t idle_decay_min_budget_bytes;   /* floor, default 0 */
    double idle_decay_sweep_interval_hours; /* default 12 */

    /* Video shape. Both modes are mc_video_shape_t; 0 = unset, which the core
       must be able to tell from an explicit MC_VIDEO_SHAPE_WHOLE, since only
       the latter refuses chunk eviction rather than promoting storage. */
    int video_storage_mode;
    int video_eviction_mode;
    int64_t chunk_size_bytes;       /* 0 = use default (4MB), progressive only */

    /* Video prefetch defaults (used when mc_create_session gets MC_DOWNLOAD_MODE_DEFAULT) */
    int64_t prefetch_bytes;             /* 0 = no initial prefetch (explicit bytes win over seconds) */
    int64_t prefetch_seconds;           /* 0 = no seconds-based prefetch; ignored when prefetch_bytes > 0 */
    int64_t fetch_ahead_seconds;        /* sliding fetch-ahead window. 0 = use default (10s) */
    int download_mode;      /* MC_DOWNLOAD_MODE_PROGRESSIVE (0) or MC_DOWNLOAD_MODE_FULL (1) */

    /* Cache plugins (opaque handles from mc_create_cache_plugin_from_factory*).
       Ownership transfers to the cache; each handle is consumed by mc_create
       and deleted when the cache is destroyed. NULL / plugin_count=0 disables. */
    void* _Nonnull * _Nullable plugins;
    int plugin_count;
} mc_config_t;

/* Zero the struct, then set the fields whose "unset" is not 0 - today just
   ttl, where 0 means "expire immediately". Safe on an already-zeroed
   struct, and forward-compatible with fields added later. */
void mc_config_init(mc_config_t* config);

/* Lifecycle */
mc_cache_t _Nullable mc_create(const mc_config_t* config);
mc_cache_t _Nullable mc_create_with_urlsession(const mc_config_t* config);
/* Returns a heap-allocated shared_ptr<PlatformHttp>* wrapping URLSession.
   Caller must cast to std::shared_ptr<mediacache::PlatformHttp>* and delete after use. */
void* _Nullable mc_create_urlsession_http(void);
void mc_destroy(mc_cache_t _Nullable cache);

/* Get / Has */
typedef struct {
    const char* uri;
    int from_cache;
    int64_t size_bytes;
    const char* cache_key;
    const char* _Nullable error;  /* NULL when no error; set on CacheOnly miss etc. */
} mc_get_result_t;

/* Get options - start from mc_get_options_init (declared after the struct).
   IMPORTANT: this struct layout MUST stay byte-for-byte identical to the
   canonical `mediacache::mc_get_options_t` in
   `mediacache/mediacache.h` (same field order/types) - the C++ side
   (`mediacache_capi.cpp`) reads it back through that header, so any divergence
   is an ABI mismatch. Keep the two in sync. */
typedef struct {
    const char* _Nullable strategy;             /* strategy type; NULL = unset */
    const char* _Nullable strategy_config_json; /* one-off options, JSON object of scalars; NULL = none */
    int64_t ttl;                  /* seconds; MC_TTL_UNSET (-1) = use server headers, 0 = expire immediately */
    const char* _Nullable cache_key; /* NULL = use url as key */
    int ignore_server_headers;    /* boolean */
    const char* _Nonnull * _Nullable tags; /* array of tag strings, NULL = none */
    int tag_count;                /* number of tags */
    const char* _Nonnull * _Nullable header_keys;   /* array of header key strings, NULL = none */
    const char* _Nonnull * _Nullable header_values; /* array of header value strings, NULL = none */
    int header_count;             /* number of header key-value pairs */
    /* Signed URL resolver callback: given a key, writes fresh signed URL to url_out.
       Returns expires_at epoch ms (0 = unknown), -1 on error. NULL = no signed URLs. */
    int64_t (* _Nullable resolve_signed_url)(const char* cache_key, char* url_out, int url_out_size, void* _Nullable ctx);
    void* _Nullable resolve_signed_url_ctx; /* opaque context for the callback */
    int pinned;                   /* boolean: if 1, pin the entry after get */
    int include_query_string;     /* -1 = use config default, 0 = false, 1 = true */
    const char* _Nullable retry_config_json; /* RetryPolicy JSON override; NULL = cache policy */
    /* DownloadPriority: 0=High, 1=Normal, 2=Low, 3=Background. Anything outside
       0..3 (incl. -1) is treated as "not set" → C++ default (Normal). NOTE: a
       calloc/memset-zeroed struct leaves this 0 (=High); set `priority_set` and
       this field explicitly, or leave both 0 and rely on the resolver default. */
    int priority;
    /* Persisted request defaults (mirror JS `CacheRequestOptions`). NULL/empty
       leaves a field unset (falls through to entry/cache layer). */
    const char* _Nullable credentials; /* "include" | "omit" | "same-origin"; NULL = unset */
    const char* _Nullable naming;       /* "original" | "uuid"; NULL = unset */
    const char* _Nullable filename;     /* explicit storage filename override; NULL = unset */
    const char* _Nullable version;      /* version stamp persisted on entry; NULL = unset */
    int priority_set;             /* 1 = `priority` is explicit (overrides entry-stored) */
    /* Per-session head-prefetch override for streaming. Consumed only by
       `mc_create_session_opts` (ignored by mc_get/mc_put). 0 = unset → fall
       back to the cache-level VideoPrefetchDefaults (mc_config_t.prefetch_*).
       Explicit bytes win over seconds; both mirror web `cache.stream()`'s
       prefetchHead. Seconds resolve lazily inside the session (probe + moov). */
    int64_t prefetch_bytes;
    int64_t prefetch_seconds;
} mc_get_options_t;

/* Zeroes the struct and sets ttl to MC_TTL_UNSET. See mc_config_init. */
void mc_get_options_init(mc_get_options_t* options);

mc_get_result_t mc_get(mc_cache_t cache, const char* url, const mc_get_options_t* opts);
int mc_has(mc_cache_t cache, const char* cache_key);

/* Invalidation */
void mc_invalidate(mc_cache_t cache, const char* cache_key);
int mc_invalidate_by_tag(mc_cache_t cache, const char* tag);
void mc_clear(mc_cache_t cache);

/* The unit a video is stored in and reclaimed by. Tri-state so that a zeroed
   struct reads back as "the caller did not choose". */
typedef enum {
    MC_VIDEO_SHAPE_UNSET = 0,
    MC_VIDEO_SHAPE_WHOLE = 1,
    MC_VIDEO_SHAPE_CHUNK = 2
} mc_video_shape_t;

/* Prefetch strategy constants */
#define MC_DOWNLOAD_MODE_PROGRESSIVE  0
#define MC_DOWNLOAD_MODE_FULL         1
#define MC_DOWNLOAD_MODE_DEFAULT     -1  /* Use cache-level download_mode */

/* Streaming. `cache_strategy` is a strategy type; NULL = the cache level. */
mc_session_t _Nullable mc_create_session(mc_cache_t cache, const char* cache_key, const char* url,
                                         int download_mode, const char* _Nullable cache_strategy);
/* Streaming with the full per-request option bundle (mc_get_options_t) - makes
   the streamed video a first-class cache entry honouring
   ttl/tags/headers/priority/retry/pinned/signed-URL/version on its range
   fetches. The video shape for the stream travels in `options`. `options` may
   be NULL (equivalent to mc_create_session). */
mc_session_t _Nullable mc_create_session_opts(mc_cache_t cache, const char* cache_key, const char* url,
                                              int download_mode, const char* _Nullable cache_strategy,
                                              const mc_get_options_t* _Nullable options);

/* 1 if `type` is a built-in strategy or has a registered C++ factory, else 0. */
int mc_is_known_strategy_type(const char* _Nullable type);
void mc_destroy_session(mc_session_t _Nullable session);
/* Blocking read of what the cache holds for `cache_key`; never a network-only
   session's bytes. A player reads its own session with mc_session_read_blocking. */
int mc_read_blocking(mc_cache_t cache, const char* cache_key, int64_t start, int64_t end,
                     uint8_t* buffer, size_t buffer_size);
/* A player's blocking read of what `session` streams: a network-only session's
   bytes come from its memory buffer, any other's from the cache. Returns bytes
   copied, or -1 on timeout. */
int mc_session_read_blocking(mc_cache_t cache, mc_session_t session, int64_t start, int64_t end,
                             uint8_t* buffer, size_t buffer_size);
/* The session's resource size in bytes, -1 while unknown. */
int64_t mc_session_total_size(mc_session_t session);
void mc_request_range(mc_session_t session, int64_t start, int64_t end);
void mc_session_player_idle(mc_session_t session);
/* Issue a seconds-based prefetch. Returns the byte count actually requested,
 * or 0 if metadata isn't yet known. */
int64_t mc_session_prefetch_seconds(mc_session_t session, int64_t seconds);

/* Buffered ranges - returns count written; each range is [out_ranges[i*2], out_ranges[i*2+1]) */
int mc_get_buffered_ranges(mc_cache_t cache, const char* cache_key,
                           int64_t* out_ranges, int max_ranges);

/* Total size */
int64_t mc_get_total_size(mc_cache_t cache, const char* cache_key);

/* Downloads */
void mc_enqueue_download(mc_cache_t cache, const char* cache_key, const char* url,
                         int64_t from_bytes, int64_t to_bytes, int priority);
void mc_cancel_download(mc_cache_t cache, const char* cache_key);

/* Stats */
typedef struct {
    int64_t total_size;
    int64_t max_size;
    int entry_count;
    int active_downloads;
    int queued_downloads;
} mc_stats_t;

mc_stats_t mc_get_stats(mc_cache_t cache);

/* Cache-level fetch-ahead default (VideoPrefetchDefaults.bufferAheadMs, ms).
   Lets a platform player honor a cache-configured fetchAheadSeconds when a
   per-session override isn't supplied (e.g. iOS maps it to
   AVPlayerItem.preferredForwardBufferDuration). Returns the ms window; the
   built-in default is 10000 (10s). */
int64_t mc_get_fetch_ahead_ms(mc_cache_t cache);

/* Metrics */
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
} mc_metrics_t;

mc_metrics_t mc_get_metrics(mc_cache_t cache);
void mc_reset_metrics(mc_cache_t cache);

/* Audit */
typedef struct {
    const char* cache_key;
    const char* url;
    int64_t total_size;
    int64_t cached_bytes;
    int complete;
    int64_t created_at;
    int64_t last_accessed_at;
    int64_t expires_at;
    int pinned; /* boolean: 1 if pinned */
    int64_t chunk_index;              /* -1 if not a chunk */
    int chunk_count;                  /* total expected chunks (on parent entries) */
    int cached_chunk_count;           /* currently cached chunks (on parent entries) */
    const char* _Nullable video_eviction_mode; /* "whole" or "chunk" (on parent entries) */
    const char* filename;             /* actual filename in storage */
} mc_entry_t;

int mc_list_all(mc_cache_t cache, mc_entry_t* entries, int max_entries);
int mc_entry_count(mc_cache_t cache);
int mc_get_entry(mc_cache_t cache, const char* cache_key, mc_entry_t* entry);

/* Sync */
typedef struct {
    int orphaned_entries;
    int orphaned_files;
    int removed_files;
} mc_sync_result_t;

mc_sync_result_t mc_sync(mc_cache_t cache, int remove_orphans);

/* Connectivity */
void* _Nullable mc_create_connectivity_observer(void);
void mc_destroy_connectivity_observer(void* _Nullable observer);
void mc_set_online(void* observer, int online);

/* Tee buffer - resize the in-memory sliding window for a cache key. */
/* Compute an ideal capacity from video totalSize (bytes) and duration (ms). */
size_t mc_compute_tee_capacity(int64_t total_size, double duration_ms);
/* Resize the tee buffer for a specific key (auto-clamped to [512KB, 32MB]). */
void mc_resize_tee(mc_cache_t cache, const char* cache_key, size_t capacity);

/* Sweep & activity */
void mc_mark_active(mc_cache_t cache);
int mc_run_proactive_sweep(mc_cache_t cache);
int mc_run_idle_sweep(mc_cache_t cache);
int mc_run_background_sweep(mc_cache_t cache);

/* Pin / unpin - pinned entries survive eviction policies and sweeps (only TTL removes them) */
void mc_pin(mc_cache_t cache, const char* cache_key);
void mc_unpin(mc_cache_t cache, const char* cache_key);

/* Change what unit an existing video evicts by. `mode` is mc_video_shape_t.
   Returns 0 when the entry cannot honour it - a whole-stored video has no
   chunks to reclaim. */
int mc_set_video_eviction_mode(mc_cache_t cache, const char* cache_key, int mode);
int mc_list_chunks(mc_cache_t cache, const char* cache_key, mc_entry_t* entries, int max_entries);

/* Events - full struct payload (mirrors mc_event_t in mediacache.h). For
   CacheProgress (event_type 17): bytes_received = cachedBytes,
   total_bytes = totalSize, percent = 0..100, and
   [from_bytes, from_bytes+range_length) is the range that just changed. */
typedef struct {
    int event_type;
    const char* cache_key;
    int64_t size_bytes;
    double percent;
    const char* _Nullable reason;
    int64_t freed_bytes;
    int64_t bytes_received;
    int64_t total_bytes;
    int64_t from_bytes;
    int64_t range_length;
} mc_event_t;

typedef void (*mc_event_callback_t)(const mc_event_t* ev, void* _Nullable user_data);
int mc_on_event(mc_cache_t cache, int event_type,
                mc_event_callback_t callback, void* _Nullable user_data);
int mc_on_event_for_cache_key(mc_cache_t cache, int event_type, const char* cache_key,
                        mc_event_callback_t callback, void* _Nullable user_data);
/* Owned-delivery variant for async consumers (e.g. Dart FFI
   NativeCallable.listener): the callback receives a heap-allocated, deep-copied
   mc_event_t it MUST release with mc_event_free. See mediacache.h for details. */
int mc_on_event_owned(mc_cache_t cache, int event_type,
                      mc_event_callback_t callback, void* _Nullable user_data);
void mc_event_free(mc_event_t* _Nullable ev);
void mc_remove_event(mc_cache_t cache, int listener_id);

/* Custom eviction policy - wrap an app-provided IEvictionPolicy* into an opaque handle.
   The raw_policy_ptr must point to a heap-allocated std::shared_ptr<IEvictionPolicy>.
   Ownership transfers to the handle; pass the handle via mc_config_t.custom_eviction_policy.
   Call mc_destroy_custom_eviction_policy only if the handle is never used in a cache. */
void* _Nullable mc_create_custom_eviction_policy(void* raw_shared_ptr);
void  mc_destroy_custom_eviction_policy(void* _Nullable handle);

/* Eviction policy factory registry - lets app code register a factory by type name
   so background workers can recreate the custom policy after a process restart.

   Preferred: use the C++ API directly from .cpp / .mm files:

       #include <mediacache/eviction_policy.h>
       mediacache::registerEvictionPolicyFactory("my_policy", createMyPolicy);

   The C wrappers below are thin delegates for pure-C consumers. */
void* _Nullable mc_create_eviction_policy_from_factory(const char* type_name);
/** Create a policy from the factory registry with a typed config dictionary.
    Pass an NSDictionary* (as opaque pointer) whose values are NSNumber or NSString.
    NULL config is equivalent to an empty map. */
void* _Nullable mc_create_eviction_policy_from_factory_with_dict(
    const char* type_name, const void* _Nullable config_dict);
int   mc_has_eviction_policy_factory(const char* type_name);

/* ───────────────────────── Cache Plugins ─────────────────────────────

   Same story as the eviction-policy factory registry above - hybrid SDKs
   register plugins by NAME (string identifier + scalar config map) to
   keep data-heavy bytes off the language bridge. Users drop a C++ file
   into their native target that calls:

       #include <mediacache/cache_plugin.h>
       mediacache::registerCachePluginFactory("my-plugin", createMyPlugin);

   Then from Swift / Obj-C / RN JS / Capacitor TS / Flutter Dart they
   pass the type name + optional scalar config. The C wrappers below
   return an opaque handle that must be fed into mc_config_t.plugins[]
   (ownership transfers to the cache on mc_create). */
void* _Nullable mc_create_cache_plugin_from_factory(const char* type_name);
/** With typed config dictionary (NSDictionary* / Map<String, Any>). Values
    may be NSNumber (Int/Double/Bool) or NSString. NULL is empty-map. */
void* _Nullable mc_create_cache_plugin_from_factory_with_dict(
    const char* type_name, const void* _Nullable config_dict);
int   mc_has_cache_plugin_factory(const char* type_name);
/** Dispose a handle that was never consumed by mc_create (leaks otherwise). */
void  mc_destroy_cache_plugin_handle(void* _Nullable handle);

#if defined(__clang__)
#pragma clang assume_nonnull end
#endif

#ifdef __cplusplus
}
#endif

#endif /* CMEDIACACHE_H */
