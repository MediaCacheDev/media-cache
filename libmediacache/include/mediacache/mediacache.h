#ifndef MEDIACACHE_H
#define MEDIACACHE_H

#include <stdint.h>
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef void* mc_cache_t;
typedef void* mc_session_t;

// Lifecycle
mc_cache_t mc_create(const char* base_path, int64_t max_size_bytes);
mc_cache_t mc_create_with_urlsession(const char* base_path, int64_t max_size_bytes);
// Returns a heap-allocated shared_ptr<PlatformHttp>* wrapping URLSession.
// Caller must cast to std::shared_ptr<mediacache::PlatformHttp>* and delete after use.
void* mc_create_urlsession_http(void);
void mc_destroy(mc_cache_t cache);

// Get / Has
typedef struct {
    const char* uri;      // valid until next mc_get or mc_destroy
    int from_cache;
    int64_t size_bytes;
    const char* key;
    const char* error;    // NULL when no error; set on CacheOnly miss etc.
} mc_get_result_t;

mc_get_result_t mc_get(mc_cache_t cache, const char* url, int strategy, int64_t ttl);
int mc_has(mc_cache_t cache, const char* key);

// Invalidation
void mc_invalidate(mc_cache_t cache, const char* key);
int mc_invalidate_by_tag(mc_cache_t cache, const char* tag);
void mc_clear(mc_cache_t cache);

// Prefetch strategy constants for mc_create_session
#define MC_PREFETCH_PROGRESSIVE  0
#define MC_PREFETCH_FULL         1

// Streaming
mc_session_t mc_create_session(mc_cache_t cache, const char* key, const char* url);
mc_session_t mc_create_session_ex(mc_cache_t cache, const char* key, const char* url,
                                  int prefetch_strategy);
void mc_destroy_session(mc_session_t session);
int mc_read_blocking(mc_cache_t cache, const char* key, int64_t start, int64_t end,
                     uint8_t* buffer, size_t buffer_size);
void mc_request_range(mc_session_t session, int64_t start, int64_t end);
void mc_session_player_idle(mc_session_t session);

// Buffered ranges — returns count written; each range is [out_ranges[i*2], out_ranges[i*2+1])
int mc_get_buffered_ranges(mc_cache_t cache, const char* key,
                           int64_t* out_ranges, int max_ranges);

// Downloads
void mc_enqueue_download(mc_cache_t cache, const char* key, const char* url,
                         int64_t range_start, int64_t range_end, int priority);
void mc_cancel_download(mc_cache_t cache, const char* key);

// Stats
typedef struct {
    int64_t total_size;
    int64_t max_size;
    int entry_count;
    int active_downloads;
    int queued_downloads;
} mc_stats_t;

mc_stats_t mc_get_stats(mc_cache_t cache);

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
} mc_metrics_t;

mc_metrics_t mc_get_metrics(mc_cache_t cache);
void mc_reset_metrics(mc_cache_t cache);

// Audit
typedef struct {
    const char* key;
    const char* url;
    int64_t total_size;
    int64_t cached_bytes;
    int complete;
    int64_t created_at;
    int64_t last_accessed_at;
    int64_t expires_at;
} mc_entry_t;

int mc_list_all(mc_cache_t cache, mc_entry_t* entries, int max_entries);
int mc_entry_count(mc_cache_t cache);

// Sync
typedef struct {
    int orphaned_entries;
    int orphaned_files;
    int removed_files;
} mc_sync_result_t;

mc_sync_result_t mc_sync(mc_cache_t cache, int remove_orphans);

// Events
typedef void (*mc_event_callback_t)(int event_type, const char* key,
                                     int64_t size_bytes, double percent, void* user_data);
int mc_on_event(mc_cache_t cache, int event_type, mc_event_callback_t callback, void* user_data);
void mc_remove_event(mc_cache_t cache, int listener_id);

#ifdef __cplusplus
}
#endif
#endif // MEDIACACHE_H
