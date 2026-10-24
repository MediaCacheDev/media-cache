#include <mediacache/mediacache.h>
#include <functional>
#include <cstdint>
#include <mediacache/media_cache.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/connectivity_observer.h>
#include <mediacache/retry_policy.h>
#include <mediacache/retry_policy_json.h>
#include <mediacache/negative_cache_json.h>
#include <mediacache/config_json.h>
#include <mediacache/logging.h>
#include <mediacache/boundary.h>
#include <mediacache/ext_instances.h>
#include <nlohmann/json.hpp>
#include <vector>
#include <string>
#include <unordered_map>
#include <mutex>
#include <memory>
#include <chrono>
#include <algorithm>
#include <cstring>
#include <cstdlib>
#include <filesystem>
#include <stdexcept>

using namespace mediacache;

namespace {

// Tri-state across the boundary: MC_VIDEO_SHAPE_UNSET (and any value a caller
// zero-initialised or got wrong) reads as "not specified", which the core
// treats differently from a deliberate choice.
std::optional<VideoShape> videoShapeFromAbi(int v) noexcept {
    switch (v) {
        case MC_VIDEO_SHAPE_WHOLE: return VideoShape::Whole;
        case MC_VIDEO_SHAPE_CHUNK: return VideoShape::Chunk;
        default: return std::nullopt;
    }
}

// mc_get's failure value cannot be a zeroed struct: `error == NULL` is how the
// struct says "this succeeded". It carries the recorded message instead, whose
// lifetime is the one the field already documents - valid until this thread's
// next mc_* call.
mc_get_result_t failedGetResult() noexcept {
    mc_get_result_t r{};
    const char* recorded = boundary::lastError();
    r.error = (recorded != nullptr && *recorded != '\0') ? recorded : "mediacache: call failed";
    return r;
}

struct BodyWrapper {
    std::shared_ptr<const std::vector<uint8_t>> bytes;
};

struct SessionWrapper {
    std::shared_ptr<StreamingSession> session;
};

// Per-cache listener bucket. Each cache owns its own unsubscribe table so
// `mc_destroy` can drop every listener for that cache - eliminating the global
// shared registry's use-after-free window (callbacks firing / ids resolving
// against a freed emitter).
struct CacheListeners {
    std::mutex mutex;
    std::unordered_map<int, std::function<void()>> unsubscribers;
};

struct EventRegistry {
    std::mutex mutex;
    int nextId = 1;  // global id space so mc_remove_event(cache,id) stays simple
    std::unordered_map<MediaCache*, std::shared_ptr<CacheListeners>> byCache;
};

EventRegistry& getEventRegistry() {
    static EventRegistry reg;
    return reg;
}

std::shared_ptr<CacheListeners> listenersFor(MediaCache* mc, bool create) {
    auto& reg = getEventRegistry();
    std::lock_guard<std::mutex> lk(reg.mutex);
    auto it = reg.byCache.find(mc);
    if (it != reg.byCache.end()) return it->second;
    if (!create) return nullptr;
    auto bucket = std::make_shared<CacheListeners>();
    reg.byCache[mc] = bucket;
    return bucket;
}

int nextListenerId() {
    auto& reg = getEventRegistry();
    std::lock_guard<std::mutex> lk(reg.mutex);
    return reg.nextId++;
}

// Store an unsubscribe under a fresh id in the cache's bucket; returns the id.
int storeUnsub(MediaCache* mc, std::function<void()> unsub) {
    auto bucket = listenersFor(mc, /*create=*/true);
    int id = nextListenerId();
    std::lock_guard<std::mutex> lk(bucket->mutex);
    bucket->unsubscribers[id] = std::move(unsub);
    return id;
}

// Marshal a C++ CacheEvent into the flat C struct for the callback.
void invokeCallback(mc_event_callback_t callback, void* user_data,
                    const CacheEvent& ev) {
    mc_event_t out{};
    out.event_type = static_cast<int>(ev.type);
    out.cache_key = ev.cacheKey.c_str();
    out.size_bytes = ev.sizeBytes;
    out.percent = ev.percent;
    out.reason = ev.reason.empty() ? nullptr : ev.reason.c_str();
    out.freed_bytes = ev.freedBytes;
    out.bytes_received = ev.bytesReceived;
    out.total_bytes = ev.totalBytes;
    out.from_bytes = ev.fromBytes;
    out.range_length = ev.rangeLength;
    out.http_status = ev.httpStatus;
    out.consecutive_failures = ev.consecutiveFailures;
    out.suppress_until = ev.suppressUntil;
    callback(&out, user_data);
}

// strdup that tolerates empty → NULL (matches the borrowed marshaller, which
// leaves `reason` NULL when empty). Uses malloc so `mc_event_free`'s free()
// pairs correctly.
static char* dupOrNull(const std::string& s, bool nullWhenEmpty) {
    if (nullWhenEmpty && s.empty()) return nullptr;
    char* p = static_cast<char*>(std::malloc(s.size() + 1));
    if (p) std::memcpy(p, s.c_str(), s.size() + 1);
    return p;
}

// Owned marshal: heap-allocate a deep copy (struct + key/reason) and hand it to
// an async callback that will release it via `mc_event_free`. Needed because a
// `NativeCallable.listener` reads the pointee *after* this emit has returned, so
// the borrowed `mc_event_t` in `invokeCallback` would dangle by then.
void invokeCallbackOwned(mc_event_callback_t callback, void* user_data,
                         const CacheEvent& ev) {
    auto* out = static_cast<mc_event_t*>(std::calloc(1, sizeof(mc_event_t)));
    if (!out) return;  // OOM: drop the event rather than crash the emitter.
    out->event_type = static_cast<int>(ev.type);
    out->cache_key = dupOrNull(ev.cacheKey, /*nullWhenEmpty=*/false);
    out->size_bytes = ev.sizeBytes;
    out->percent = ev.percent;
    out->reason = dupOrNull(ev.reason, /*nullWhenEmpty=*/true);
    out->freed_bytes = ev.freedBytes;
    out->bytes_received = ev.bytesReceived;
    out->total_bytes = ev.totalBytes;
    out->from_bytes = ev.fromBytes;
    out->range_length = ev.rangeLength;
    out->http_status = ev.httpStatus;
    out->consecutive_failures = ev.consecutiveFailures;
    out->suppress_until = ev.suppressUntil;
    callback(out, user_data);
}

MediaCache* cast(mc_cache_t c) {
    return static_cast<MediaCache*>(c);
}

// ── Owned log delivery (mc_set_cache_log_callback_owned) ────────────────
//
// A trampoline, for the same reason invokeCallbackOwned exists: the core emits
// borrowed records, and an async consumer reads them after the emit returns.
// The (callback, user_data) pair lives here rather than in the caller so it
// outlives the registering call and can be dropped with the cache.
struct OwnedLogSink {
    mc_log_record_callback_t callback;
    void* userData;
};

std::mutex g_ownedLogMutex;
// Every sink a cache has ever had, not just the current one. `deliver` copies
// the sink handle under a lock and then calls outside it, so a record already
// in flight still holds the pointer after a swap; freeing on replacement would
// be a narrow use-after-free. They are one word each and swaps are rare, so the
// whole list is released once the cache - and the threads that emit - are gone.
std::unordered_map<mc_cache_t, std::vector<std::unique_ptr<OwnedLogSink>>> g_ownedLogSinks;

void ownedLogTrampoline(int level, const char* event,
                        const mc_log_field_t* fields, int field_count,
                        void* user_data) {
    auto* sink = static_cast<OwnedLogSink*>(user_data);
    if (!sink || !sink->callback) return;

    auto* out = static_cast<mc_log_record_t*>(std::calloc(1, sizeof(mc_log_record_t)));
    if (!out) return;  // OOM: drop the record rather than take down the emitter.
    out->level = level;
    out->event = dupOrNull(event ? event : "", /*nullWhenEmpty=*/false);
    out->field_count = field_count > 0 ? field_count : 0;

    if (out->field_count > 0 && fields) {
        auto* copies = static_cast<mc_log_field_t*>(
            std::calloc(static_cast<size_t>(out->field_count), sizeof(mc_log_field_t)));
        if (!copies) {
            std::free(const_cast<char*>(out->event));
            std::free(out);
            return;
        }
        for (int i = 0; i < out->field_count; ++i) {
            copies[i] = fields[i];
            copies[i].key = dupOrNull(fields[i].key ? fields[i].key : "", false);
            copies[i].s = fields[i].s ? dupOrNull(fields[i].s, false) : nullptr;
        }
        out->fields = copies;
    }
    sink->callback(out, sink->userData);
}

void dropOwnedLogSink(mc_cache_t cache) {
    std::lock_guard<std::mutex> lk(g_ownedLogMutex);
    g_ownedLogSinks.erase(cache);
}

SessionWrapper* castSession(mc_session_t s) {
    return static_cast<SessionWrapper*>(s);
}

// Bridge: retry policy JSON is parsed via the shared helper in
// retry_policy_json.h (std::string_view). This keeps parsing logic
// centralized across mediacache_capi, MCNativeCache.mm and jni_bridge.cpp.
static bool parseRetryPolicyJsonC(const char* json, RetryPolicy& out) {
    if (!json || !*json) return false;
    return parseRetryPolicyJson(std::string_view(json), out);
}

DownloadPriority intToPriority(int p) {
    switch (p) {
        case 0:  return DownloadPriority::High;
        case 2:  return DownloadPriority::Low;
        case 3:  return DownloadPriority::Background;
        default: return DownloadPriority::Normal;
    }
}

// Populate the persistable subset of mc_entry_t from a CacheEntry. The
// thread-local string buffers backing the const char* fields are owned by
// the caller (see `mc_list_all` / `mc_get_entry`).
struct EntryStrBuf {
    std::string strategy;
    std::string credentials;
    std::string naming;
    std::string version;
    std::string retryJson;
    std::string headersJson;
    std::string tagsJson;
};

void fillEntryRequestDefaults(mc_entry_t& out, const CacheEntry& e, EntryStrBuf& buf) {
    buf.strategy = e.strategy;
    out.strategy = buf.strategy.empty() ? nullptr : buf.strategy.c_str();
    out.priority_default = e.priority;
    out.ignore_server_headers = e.ignoreServerHeaders;
    out.include_query_string = e.includeQueryString;
    out.refetchable = e.url.empty() ? 0 : 1;

    buf.credentials = e.credentials;
    out.credentials = buf.credentials.empty() ? nullptr : buf.credentials.c_str();
    buf.naming = e.naming;
    out.naming = buf.naming.empty() ? nullptr : buf.naming.c_str();
    buf.version = e.version;
    out.version = buf.version.empty() ? nullptr : buf.version.c_str();

    if (e.retry.has_value()) {
        buf.retryJson = retryPolicyToJsonString(*e.retry);
        out.retry_config_json = buf.retryJson.c_str();
    } else {
        buf.retryJson.clear();
        out.retry_config_json = nullptr;
    }

    if (!e.requestHeaders.empty()) {
        buf.headersJson = nlohmann::json(e.requestHeaders).dump();
        out.request_headers_json = buf.headersJson.c_str();
    } else {
        buf.headersJson.clear();
        out.request_headers_json = nullptr;
    }

    if (!e.tags.empty()) {
        buf.tagsJson = nlohmann::json(e.tags).dump();
        out.tags_json = buf.tagsJson.c_str();
    } else {
        buf.tagsJson.clear();
        out.tags_json = nullptr;
    }
}

void ensureIndexEntry(MediaCache* cache, const std::string& cacheKey, const std::string& url) {
    if (!cache->index().has(cacheKey)) {
        CacheEntry entry;
        entry.cacheKey = cacheKey;
        entry.url = url;
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        entry.createdAt = now;
        entry.lastAccessedAt = now;
        cache->index().put(entry);
    }
}

}  // namespace

// 0 (the calloc default) and negatives mean "unset" on every C struct.
static TransportTimeouts timeoutsFromC(int64_t connectMs, int64_t stallMs) {
    TransportTimeouts t;
    if (connectMs > 0) t.connectMs = connectMs;
    if (stallMs > 0) t.stallMs = stallMs;
    return t;
}

// --- Lifecycle ---

static MediaCacheConfig configFromC(const mc_config_t* c) {
    MediaCacheConfig cfg;

    // Handles mc_create consumes, taken before anything below can throw, so
    // they are released rather than leaked whether or not the cache comes up.
    // A plugin handle is a heap-allocated std::shared_ptr<CachePlugin>* from
    // the factory helpers further down.
    cfg.storageAdapter = ext::takeStorageAdapter(c->storage_adapter);
    cfg.indexAdapter = ext::takeIndexAdapter(c->index_adapter);
    cfg.evictionPolicy = ext::takeEvictionPolicy(c->eviction_policy_instance);
    if (c->plugin_count > 0 && c->plugins) {
        for (int i = 0; i < c->plugin_count; ++i) {
            std::unique_ptr<std::shared_ptr<CachePlugin>> holder(
                static_cast<std::shared_ptr<CachePlugin>*>(c->plugins[i]));
            if (holder && *holder) cfg.plugins.push_back(std::move(*holder));
        }
    }

    if (c->base_path) cfg.basePath = c->base_path;
    if (c->max_size_bytes > 0) cfg.maxSizeBytes = c->max_size_bytes;
    if (c->strategy && *c->strategy) cfg.strategy = c->strategy;
    if (c->strategy_config_json && *c->strategy_config_json) {
        cfg.strategyConfig = scalarConfigFromJson(c->strategy_config_json);
    }
    if (c->strategies_json && *c->strategies_json) {
        cfg.strategies = parseStrategyDescriptorsJson(c->strategies_json);
    }
    cfg.ttl = c->ttl;
    if (c->max_concurrent_downloads > 0) cfg.maxConcurrentDownloads = c->max_concurrent_downloads;
    if (c->cleanup_interval_ms > 0) cfg.cleanupIntervalMs = c->cleanup_interval_ms;
    if (c->download_progress_interval_ms > 0) cfg.downloadProgressIntervalMs = c->download_progress_interval_ms;
    if (c->download_progress_min_bytes > 0) cfg.downloadProgressMinBytes = c->download_progress_min_bytes;
    if (c->cache_progress_interval_ms > 0) cfg.cacheProgressIntervalMs = c->cache_progress_interval_ms;
    if (c->cache_progress_min_bytes > 0) cfg.cacheProgressMinBytes = c->cache_progress_min_bytes;
    cfg.logLevel = c->log_level;
    cfg.logCallback = c->log_callback;
    cfg.logCallbackUserData = c->log_user_data;
    if (c->name) cfg.name = c->name;
    cfg.redactUrls = (c->log_raw_urls == 0);
    cfg.ignoreServerHeaders = c->ignore_server_headers != 0;
    if (c->http) {
        auto* ptr = static_cast<std::shared_ptr<PlatformHttp>*>(c->http);
        cfg.http = *ptr;
    }
    if (c->retry_config_json) {
        parseRetryPolicyJsonC(c->retry_config_json, cfg.retryPolicy);
    }
    if (c->negative_cache_json && *c->negative_cache_json) {
        parseNegativeCachePolicyJson(std::string_view(c->negative_cache_json), cfg.negativeCache);
    }
    cfg.timeouts = timeoutsFromC(c->connect_timeout_ms, c->stall_timeout_ms).over(cfg.timeouts);
    if (c->max_in_memory_body_bytes > 0) cfg.maxInMemoryBodyBytes = c->max_in_memory_body_bytes;
    if (c->connectivity) {
        auto* obs = static_cast<ConnectivityObserver*>(c->connectivity);
        cfg.connectivity = std::shared_ptr<ConnectivityObserver>(obs, [](ConnectivityObserver*){});
    }

    if (!cfg.evictionPolicy) {
        DecayConfig dc;
        if (c->decay_half_life_ms > 0) dc.decayHalfLifeMs = c->decay_half_life_ms;
        dc.sizeWeight = c->size_weight;
        dc.ageWeight = c->age_weight;
        if (c->eviction_policy_type && *c->eviction_policy_type) {
            const std::string type = c->eviction_policy_type;
            ScalarConfig policyConfig;
            if (c->eviction_policy_config_json) {
                policyConfig = scalarConfigFromJson(c->eviction_policy_config_json);
            }
            if (type == "decay") addDecayDefaults(policyConfig, dc);
            cfg.evictionPolicy = createEvictionPolicyFromFactory(type, policyConfig);
            if (!cfg.evictionPolicy) {
                throw std::invalid_argument("mediacache: unknown eviction policy type '" + type + "'");
            }
        } else {
            EvictionPolicyType ptype;
            switch (c->eviction_policy) {
                case 0:  ptype = EvictionPolicyType::LRU; break;
                case 1:  ptype = EvictionPolicyType::LFU; break;
                case 2:  ptype = EvictionPolicyType::Decay; break;
                default: ptype = EvictionPolicyType::Decay; break;
            }
            cfg.evictionPolicy = createEvictionPolicy(ptype, dc);
        }
    }

    if (c->proactive_sweep_enabled) {
        cfg.proactiveSweep.enabled = true;
        cfg.proactiveSweep.targetPercent =
            (c->proactive_sweep_target_pct > 0) ? c->proactive_sweep_target_pct : 50.0;
        cfg.proactiveSweep.intervalHours =
            (c->proactive_sweep_interval_hours > 0) ? c->proactive_sweep_interval_hours : 24.0;
    }

    if (c->idle_decay_enabled) {
        cfg.idleCacheDecay.enabled = true;
        cfg.idleCacheDecay.halfLifeDays =
            (c->idle_decay_half_life_days > 0) ? c->idle_decay_half_life_days : 7.0;
        cfg.idleCacheDecay.minBudgetBytes = c->idle_decay_min_budget_bytes;
        cfg.idleCacheDecay.sweepIntervalHours =
            (c->idle_decay_sweep_interval_hours > 0) ? c->idle_decay_sweep_interval_hours : 12.0;
    }

    if (c->storage_pressure_enabled) {
        cfg.storagePressure.enabled = true;
        if (c->storage_pressure_threshold_bytes > 0)
            cfg.storagePressure.thresholdBytes = c->storage_pressure_threshold_bytes;
        if (c->storage_pressure_target_free_bytes > 0)
            cfg.storagePressure.targetFreeBytes = c->storage_pressure_target_free_bytes;
        if (c->storage_pressure_min_budget_bytes >= 0)
            cfg.storagePressure.minBudgetBytes = c->storage_pressure_min_budget_bytes;
        if (c->storage_pressure_cooldown_ms > 0)
            cfg.storagePressure.cooldownMs = c->storage_pressure_cooldown_ms;
        switch (c->storage_pressure_aggressiveness) {
            case 0: cfg.storagePressure.aggressiveness = StoragePressureAggressiveness::Gentle; break;
            case 2: cfg.storagePressure.aggressiveness = StoragePressureAggressiveness::Aggressive; break;
            default: cfg.storagePressure.aggressiveness = StoragePressureAggressiveness::Moderate; break;
        }
    }

    cfg.videoStorageMode = videoShapeFromAbi(c->video_storage_mode);
    cfg.videoEvictionMode = videoShapeFromAbi(c->video_eviction_mode);
    if (c->chunk_size_bytes > 0) cfg.chunkSizeBytes = c->chunk_size_bytes;

    cfg.videoPrefetch.prefetchBytes = c->prefetch_bytes;
    cfg.videoPrefetch.prefetchSeconds = c->prefetch_seconds;
    // Public unit is seconds; the C++ core works in ms internally.
    if (c->fetch_ahead_seconds > 0) {
        cfg.videoPrefetch.bufferAheadMs = c->fetch_ahead_seconds * 1000;
    }
    cfg.videoPrefetch.downloadMode = (c->download_mode == MC_DOWNLOAD_MODE_FULL)
        ? DownloadMode::Full
        : DownloadMode::Progressive;

    if (c->include_query_string >= 0) {
        cfg.includeQueryString = (c->include_query_string != 0);
    }

    // Index sync. Inverted on purpose: the default is to reconcile, so the zero
    // value has to be the one that does it (see the field's comment).
    cfg.sync.onStartup = (c->sync_skip_on_startup == 0);
    cfg.sync.periodic = (c->sync_periodic != 0);
    if (c->sync_interval_ms > 0) {
        cfg.sync.intervalMs = c->sync_interval_ms;
    }
    cfg.sync.removeOrphanedFiles = (c->sync_remove_orphaned_files != 0);

    // stale-if-error: C encoding (0 = default, -1 = never, -2 = unlimited,
    // >0 = seconds) → engine encoding (-1 unlimited, 0 never, >0 seconds).
    if (c->stale_if_error == MC_STALE_IF_ERROR_NEVER) {
        cfg.staleIfError = 0;
    } else if (c->stale_if_error == MC_STALE_IF_ERROR_UNLIMITED) {
        cfg.staleIfError = -1;
    } else if (c->stale_if_error > 0) {
        cfg.staleIfError = c->stale_if_error;
    }

    // Storage layout - the C int values match StorageLayout's underlying
    // enum values exactly, so the cast is safe. Anything outside the
    // documented range falls back to Mirror (the new default).
    switch (c->layout) {
        case MC_LAYOUT_FLAT:   cfg.layout = StorageLayout::Flat; break;
        case MC_LAYOUT_HASHED: cfg.layout = StorageLayout::Hashed; break;
        case MC_LAYOUT_MIRROR:
        default:               cfg.layout = StorageLayout::Mirror; break;
    }
    if (c->naming && *c->naming) {
        cfg.naming = c->naming;
    }

    if (c->resolve_signed_url) {
        auto cb = c->resolve_signed_url;
        auto ctx = c->resolve_signed_url_ctx;
        cfg.resolveSignedUrl = [cb, ctx](const std::string& cacheKey) -> SignedUrlResult {
            char buf[4096];
            int64_t expiresAt = cb(cacheKey.c_str(), buf, sizeof(buf), ctx);
            if (expiresAt < 0) return {};
            return { std::string(buf), expiresAt };
        };
    }

    // Host-swappable persistence backends (design §11.5): select by type name
    // and forward a JSON object of scalar params (same convention as
    // retry_config_json) flattened into a ScalarConfig for the factory.
    if (c->storage_adapter_type && *c->storage_adapter_type) {
        cfg.storageAdapterType = c->storage_adapter_type;
        cfg.storageAdapterConfig = scalarConfigFromJson(
            c->storage_adapter_config_json ? c->storage_adapter_config_json : "");
    }
    if (c->index_adapter_type && *c->index_adapter_type) {
        cfg.indexAdapterType = c->index_adapter_type;
        cfg.indexAdapterConfig = scalarConfigFromJson(
            c->index_adapter_config_json ? c->index_adapter_config_json : "");
    }
    // Index write cadence + coherence (index-persistence design §5) - applied
    // via the shared JSON parser so every host serializes the same shape.
    if (c->index_tuning_json && *c->index_tuning_json) {
        parseMediaCacheConfigJson(c->index_tuning_json, cfg, nullptr);
    }

    return cfg;
}

// Zero, then undo the one place where zero is a real value. A TTL of 0 asks for
// "expire immediately", so a caller who zero-initialises and forgets gets an
// always-stale cache rather than the server-driven one they meant.
void mc_config_init(mc_config_t* config) {
    if (!config) return;
    std::memset(config, 0, sizeof(*config));
    config->ttl = MC_TTL_UNSET;
}

void mc_get_options_init(mc_get_options_t* options) {
    if (!options) return;
    std::memset(options, 0, sizeof(*options));
    options->ttl = MC_TTL_UNSET;
}

void mc_video_member_config_init(mc_video_member_config_t* config) {
    if (!config) return;
    std::memset(config, 0, sizeof(*config));
    config->ttl_sec = MC_TTL_UNSET;
    config->manifest_ttl_sec = MC_TTL_UNSET;
    config->segment_ttl_sec = MC_TTL_UNSET;
    config->key_ttl_sec = MC_TTL_UNSET;
}

mc_cache_t mc_create(const mc_config_t* config) {
    boundary::clearLastError();
    MC_CAPI_REQUIRE(config != nullptr, "mc_create", "null-config", nullptr);
    MediaCacheConfig cfg;
    try {
        cfg = configFromC(config);
        return static_cast<mc_cache_t>(new MediaCache(cfg));
    } catch (const std::exception& e) {
        // A rejected config used to be a bare NULL return with no explanation
        // (design doc D3), which left "the cache didn't come up" and "the base
        // path isn't writable" looking identical. Both the log record and
        // mc_last_error now name the cause. Reported on the process-wide target
        // because the instance that would have owned it does not exist.
        boundary::recordFailure("mc_create", e.what(), boundary::codeForException(e));
        MC_ERROR(log::Logger(), MC_LOG_EVENT_LIFECYCLE_CONFIG_REJECTED,
                 log::reason("construction-threw"), log::str(MC_LOG_FIELD_ERROR, e.what()),
                 log::code(boundary::codeForException(e)),
                 log::str(MC_LOG_FIELD_BASE_PATH, cfg.basePath));
        return nullptr;
    } catch (...) {
        boundary::recordFailure("mc_create", "unknown exception", MC_ERROR_BRIDGE_ERROR);
        MC_ERROR(log::Logger(), MC_LOG_EVENT_LIFECYCLE_CONFIG_REJECTED,
                 log::reason("construction-threw"), log::code(MC_ERROR_BRIDGE_ERROR));
        return nullptr;
    }
}

void mc_destroy(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_destroy", "null-handle");
    auto* mc = cast(cache);
    // Drop this cache's C-ABI listeners first. Erasing the bucket destroys the
    // stored unsubscribe closures WITHOUT invoking them - the emitter they
    // reference is about to be destroyed with the MediaCache, so there is
    // nothing (and no reason) to detach. This closes the use-after-free window
    // where a late mc_remove_event(cache, id) would resolve against freed state.
    {
        auto& reg = getEventRegistry();
        std::lock_guard<std::mutex> lk(reg.mutex);
        reg.byCache.erase(mc);
    }
    delete mc;
    // Only now: ~MediaCache joins the threads that emit, so no record can still
    // be inside the trampoline holding one of these.
    dropOwnedLogSink(cache);
    MC_CAPI_EXIT_VOID("mc_destroy");
}

// --- Get / Has ---

static mc_get_result_t getResultFromCpp(const GetResult& r) {
    thread_local std::string storedUri;
    thread_local std::string storedKey;
    thread_local std::string storedError;
    thread_local std::string storedErrorCode;

    storedUri = r.uri;
    storedKey = r.cacheKey;
    storedError = r.error;
    storedErrorCode = r.errorCode;

    mc_get_result_t out;
    out.uri = storedUri.c_str();
    out.from_cache = r.fromCache ? 1 : 0;
    out.size_bytes = r.sizeBytes;
    out.cache_key = storedKey.c_str();
    out.error = storedError.empty() ? nullptr : storedError.c_str();
    out.error_code = storedErrorCode.empty() ? nullptr : storedErrorCode.c_str();
    out.body = r.body ? static_cast<mc_body_t>(new BodyWrapper{r.body}) : nullptr;
    return out;
}

const uint8_t* mc_body_data(mc_body_t body) {
    return body ? static_cast<BodyWrapper*>(body)->bytes->data() : nullptr;
}

int64_t mc_body_size(mc_body_t body) {
    return body ? static_cast<int64_t>(static_cast<BodyWrapper*>(body)->bytes->size()) : 0;
}

void mc_body_release(mc_body_t body) {
    delete static_cast<BodyWrapper*>(body);
}

static GetOptions optsFromC(const mc_get_options_t* c) {
    GetOptions opts;
    opts.timeouts = timeoutsFromC(c->connect_timeout_ms, c->stall_timeout_ms);
    if (c->strategy && *c->strategy) opts.strategy = c->strategy;
    if (c->strategy_config_json && *c->strategy_config_json) {
        opts.strategyConfig = scalarConfigFromJson(c->strategy_config_json);
    }
    opts.ttl = c->ttl;
    if (c->cache_key) opts.cacheKey = c->cache_key;
    opts.ignoreServerHeaders = c->ignore_server_headers != 0;
    // Tristate mirror so the resolver can distinguish "unset" from "false".
    // Hosts that don't yet zero-init this field still get sane behavior
    // because c->ignore_server_headers defaults to 0 (false), and the JS
    // contract treats `undefined` and `false` identically when no entry
    // override exists. Only matters when the entry has a stored true.
    opts.ignoreServerHeadersTri = (c->ignore_server_headers != 0) ? 1 : -1;
    for (int i = 0; i < c->tag_count && c->tags; ++i) {
        if (c->tags[i]) opts.tags.emplace_back(c->tags[i]);
    }
    for (int i = 0; i < c->header_count && c->header_keys && c->header_values; ++i) {
        if (c->header_keys[i] && c->header_values[i]) {
            opts.headers[c->header_keys[i]] = c->header_values[i];
        }
    }
    if (c->resolve_signed_url) {
        auto cb = c->resolve_signed_url;
        auto ctx = c->resolve_signed_url_ctx;
        opts.resolveSignedUrl = [cb, ctx](const std::string& cacheKey) -> SignedUrlResult {
            char buf[4096];
            int64_t expiresAt = cb(cacheKey.c_str(), buf, sizeof(buf), ctx);
            if (expiresAt < 0) return {};
            return { std::string(buf), expiresAt };
        };
    }
    opts.pinned = c->pinned != 0;
    opts.includeQueryString = c->include_query_string;
    // Priority is a non-tristate enum on the C side (default 0=High due to
    // calloc ergonomics, see header comment). Treat any in-range value OR
    // an explicit `priority_set` flag as user intent. Bindings written
    // before priority_set existed still get correct behavior because they
    // explicitly initialize `priority` to a meaningful value (Bucket B5).
    if (c->priority >= 0 && c->priority <= 3) {
        opts.priority = intToPriority(c->priority);
        opts.prioritySet = true;
    } else {
        opts.prioritySet = (c->priority_set != 0);
    }
    if (c->credentials && *c->credentials) opts.credentials = c->credentials;
    if (c->naming && *c->naming) opts.naming = c->naming;
    if (c->filename && *c->filename) opts.filename = c->filename;
    if (c->version && *c->version) opts.version = c->version;
    // Byte range (offset path) - only when a valid window is requested, so the
    // calloc-zeroed default (0/0) and unset (-1/-1) both mean "whole resource".
    if (c->from_bytes >= 0 && c->to_bytes > c->from_bytes) {
        opts.fromBytes = c->from_bytes;
        opts.toBytes = c->to_bytes;
    }
    // Seconds window (progressive MP4) - resolved to bytes inside get() via the
    // moov. Only honoured when no explicit byte range was given.
    if (c->from_seconds >= 0 && c->to_seconds > c->from_seconds) {
        opts.fromSeconds = c->from_seconds;
        opts.toSeconds = c->to_seconds;
    }
    // stale-if-error override: C encoding (0 = inherit, -1 never, -2 unlimited,
    // >0 seconds) → engine per-request encoding (-2 unset, -1 unlimited,
    // 0 never, >0 seconds).
    if (c->stale_if_error == MC_STALE_IF_ERROR_NEVER) {
        opts.staleIfError = 0;
    } else if (c->stale_if_error == MC_STALE_IF_ERROR_UNLIMITED) {
        opts.staleIfError = kStaleIfErrorUnlimited;
    } else if (c->stale_if_error > 0) {
        opts.staleIfError = c->stale_if_error;
    }
    opts.maxInMemoryBodyBytes = c->max_in_memory_body_bytes;
    opts.requestId = c->request_id;
    return opts;
}

mc_get_result_t mc_get(mc_cache_t cache, const char* url, const mc_get_options_t* c) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get", "null-handle", failedGetResult());
    GetOptions opts;
    if (c) {
        opts = optsFromC(c);
        // Shallow-merge cache-level retry policy ← item-level JSON so hosts
        // can pass partial overrides (e.g. `{"maxRetries":5}`) without
        // re-specifying the whole shape.
        if (c->retry_config_json && *c->retry_config_json) {
            RetryPolicy merged = cast(cache)->retryPolicy();
            if (parseRetryPolicyJsonC(c->retry_config_json, merged)) {
                opts.retry = merged;
            }
        }
        // Same shallow-merge for the negative cache, so a host can pass
        // `{"consult":false}` alone and inherit the rest.
        if (c->negative_cache_json && *c->negative_cache_json) {
            NegativeCachePolicy merged = cast(cache)->negativeCachePolicy();
            if (parseNegativeCachePolicyJson(std::string_view(c->negative_cache_json), merged)) {
                opts.negativeCache = merged;
            }
        }
    }
    auto result = cast(cache)->get(url, opts);
    return getResultFromCpp(result);
    MC_CAPI_EXIT("mc_get", failedGetResult());
}

int mc_has(mc_cache_t cache, const char* cacheKey) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_has", "null-handle", 0);
    return cast(cache)->has(cacheKey) ? 1 : 0;
    MC_CAPI_EXIT("mc_has", 0);
}

// --- Put ---

// Shared key-out copier - used by mc_put and mc_put_from_path so they
// surface failures and truncations identically to the caller.
static int writePutCacheKeyOut(const std::string& cacheKey, char* cache_key_out, int cache_key_out_size) {
    if (cacheKey.empty()) return -1;
    if (cache_key_out && cache_key_out_size > 0) {
        size_t n = std::min<size_t>(cacheKey.size(), static_cast<size_t>(cache_key_out_size - 1));
        std::memcpy(cache_key_out, cacheKey.data(), n);
        cache_key_out[n] = '\0';
    }
    return 0;
}

// Shared opts marshaller - pulls the C struct into a C++ GetOptions and
// applies the per-cache RetryPolicy overlay if a JSON override is present.
static GetOptions optsFromCWithRetry(MediaCache* cache, const mc_get_options_t* c) {
    GetOptions opts;
    if (!c) return opts;
    opts = optsFromC(c);
    if (c->retry_config_json && *c->retry_config_json) {
        RetryPolicy merged = cache->retryPolicy();
        if (parseRetryPolicyJsonC(c->retry_config_json, merged)) {
            opts.retry = merged;
        }
    }
    return opts;
}

void mc_prefetch(mc_cache_t cache,
                 const mc_prefetch_item_t* items, size_t count,
                 const mc_get_options_t* shared) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_prefetch", "null-handle");
    if (!cache || !items || count == 0) return;
    MediaCache* c = cast(cache);

    // Shared layer (nullable). Its cache_key - if any - is dropped inside the
    // core's prefetch merge, so no collision even if a host passes one.
    GetOptions sharedOpts = shared ? optsFromCWithRetry(c, shared) : GetOptions{};

    std::vector<PrefetchItem> list;
    list.reserve(count);
    for (size_t i = 0; i < count; ++i) {
        const mc_prefetch_item_t& in = items[i];
        if (!in.url || !*in.url) continue;  // skip malformed entries
        PrefetchItem item;
        item.url = in.url;
        if (in.options) {
            item.options = optsFromCWithRetry(c, in.options);
            item.optionsSet = true;
        }
        list.push_back(std::move(item));
    }
    if (list.empty()) return;
    c->prefetch(list, sharedOpts);
    MC_CAPI_EXIT_VOID("mc_prefetch");
}

int mc_put(mc_cache_t cache, const char* url, const uint8_t* data, int64_t size,
           const mc_get_options_t* c, char* cache_key_out, int cache_key_out_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_put", "null-handle", -1);
    if (!cache) return -1;
    auto opts = optsFromCWithRetry(cast(cache), c);
    std::string urlStr = (url ? std::string(url) : std::string{});
    std::string cacheKey = cast(cache)->put(
        urlStr,
        data,
        (size > 0) ? static_cast<size_t>(size) : 0,
        opts);
    return writePutCacheKeyOut(cacheKey, cache_key_out, cache_key_out_size);
    MC_CAPI_EXIT("mc_put", -1);
}

int mc_put_from_path(mc_cache_t cache, const char* url, const char* src_path,
                     int move, const mc_get_options_t* c,
                     char* cache_key_out, int cache_key_out_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_put_from_path", "null-handle", -1);
    if (!cache || !src_path || !*src_path) return -1;
    auto opts = optsFromCWithRetry(cast(cache), c);
    std::string urlStr = (url ? std::string(url) : std::string{});
    std::string cacheKey = cast(cache)->putFromPath(urlStr, src_path, opts, move != 0);
    return writePutCacheKeyOut(cacheKey, cache_key_out, cache_key_out_size);
    MC_CAPI_EXIT("mc_put_from_path", -1);
}

// --- Invalidation ---

void mc_invalidate(mc_cache_t cache, const char* cacheKey) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_invalidate", "null-handle");
    cast(cache)->invalidate(cacheKey);
    MC_CAPI_EXIT_VOID("mc_invalidate");
}

int mc_invalidate_many(mc_cache_t cache, const char** cache_keys, int count) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_invalidate_many", "null-handle", -1);
    if (cache_keys == nullptr || count <= 0) return 0;
    std::vector<std::string> list;
    list.reserve(static_cast<size_t>(count));
    for (int i = 0; i < count; i++) {
        if (cache_keys[i] != nullptr) list.emplace_back(cache_keys[i]);
    }
    return cast(cache)->invalidateMany(list);
    MC_CAPI_EXIT("mc_invalidate_many", -1);
}

int mc_invalidate_by_tag(mc_cache_t cache, const char* tag) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_invalidate_by_tag", "null-handle", -1);
    return cast(cache)->invalidateByTag(tag);
    MC_CAPI_EXIT("mc_invalidate_by_tag", -1);
}

static InvalidationMode invalidationModeFromC(int mode) {
    return mode == MC_INVALIDATE_SOFT ? InvalidationMode::Soft : InvalidationMode::Hard;
}

void mc_invalidate_mode(mc_cache_t cache, const char* cacheKey, int mode) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_invalidate_mode", "null-handle");
    MC_CAPI_REQUIRE_VOID(cacheKey != nullptr, "mc_invalidate_mode", "null-cache-key");
    cast(cache)->invalidate(cacheKey, invalidationModeFromC(mode));
    MC_CAPI_EXIT_VOID("mc_invalidate_mode");
}

int mc_invalidate_many_mode(mc_cache_t cache, const char** cache_keys, int count, int mode) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_invalidate_many_mode", "null-handle", -1);
    if (cache_keys == nullptr || count <= 0) return 0;
    std::vector<std::string> list;
    list.reserve(static_cast<size_t>(count));
    for (int i = 0; i < count; i++) {
        if (cache_keys[i] != nullptr) list.emplace_back(cache_keys[i]);
    }
    return cast(cache)->invalidateMany(list, invalidationModeFromC(mode));
    MC_CAPI_EXIT("mc_invalidate_many_mode", -1);
}

int mc_invalidate_by_tag_mode(mc_cache_t cache, const char* tag, int mode) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_invalidate_by_tag_mode", "null-handle", -1);
    MC_CAPI_REQUIRE(tag != nullptr, "mc_invalidate_by_tag_mode", "null-tag", -1);
    return cast(cache)->invalidateByTag(tag, invalidationModeFromC(mode));
    MC_CAPI_EXIT("mc_invalidate_by_tag_mode", -1);
}

// --- Revalidation ---

static int revalidateStatusToC(RevalidateStatus status) {
    switch (status) {
        case RevalidateStatus::Updated: return MC_REVALIDATE_UPDATED;
        case RevalidateStatus::NotModified: return MC_REVALIDATE_NOT_MODIFIED;
        case RevalidateStatus::Failed: return MC_REVALIDATE_FAILED;
        case RevalidateStatus::Unsupported: return MC_REVALIDATE_UNSUPPORTED;
    }
    return MC_REVALIDATE_FAILED;
}

int mc_revalidate(mc_cache_t cache, const char* cache_key, int force, mc_revalidate_result_t* out) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_revalidate", "null-handle", -1);
    MC_CAPI_REQUIRE(cache_key != nullptr, "mc_revalidate", "null-cache-key", -1);
    MC_CAPI_REQUIRE(out != nullptr, "mc_revalidate", "null-out", -1);
    RevalidateOptions opts;
    opts.force = force != 0;
    RevalidateResult r = cast(cache)->revalidate(cache_key, opts);

    thread_local std::string storedUri;
    thread_local std::string storedError;
    thread_local std::string storedErrorCode;
    thread_local std::string storedReason;
    storedUri = r.uri;
    storedError = r.error;
    storedErrorCode = r.errorCode;
    storedReason = r.reason;

    out->status = revalidateStatusToC(r.status);
    out->size_bytes = r.sizeBytes;
    out->uri = storedUri.c_str();
    out->error = r.status == RevalidateStatus::Failed ? storedError.c_str() : nullptr;
    out->error_code = storedErrorCode.empty() ? nullptr : storedErrorCode.c_str();
    out->reason = storedReason.empty() ? nullptr : storedReason.c_str();
    return 0;
    MC_CAPI_EXIT("mc_revalidate", -1);
}

void mc_clear(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_clear", "null-handle");
    cast(cache)->clear();
    MC_CAPI_EXIT_VOID("mc_clear");
}

// --- Streaming ---

mc_session_t mc_create_session_opts(mc_cache_t cache, const char* cacheKey, const char* url,
                                    int download_mode, const char* cache_strategy,
                                    const mc_get_options_t* options) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_create_session_opts", "null-handle", nullptr);
    StreamingConfig config;
    if (download_mode == MC_DOWNLOAD_MODE_DEFAULT) {
        config.downloadMode = cast(cache)->videoPrefetchDefaults().downloadMode;
    } else {
        config.downloadMode = (download_mode == MC_DOWNLOAD_MODE_FULL)
            ? DownloadMode::Full
            : DownloadMode::Progressive;
    }

    if (options) {
        // Reuse the same marshaller (+ retry JSON overlay) as mc_get so a
        // streamed video honours the full per-request option set.
        config.requestOptions = optsFromCWithRetry(cast(cache), options);
        // Strategy: prefer the explicit one on the options bundle (so callers
        // that build a single mc_get_options_t don't have to also pass it
        // positionally); fall back to the positional arg otherwise.
        config.cacheStrategy = !config.requestOptions.strategy.empty()
            ? config.requestOptions.strategy
            : std::string(cache_strategy ? cache_strategy : "");
        // Per-session head-prefetch override (0 = unset → cache-level default).
        config.prefetchBytes = options->prefetch_bytes;
        config.prefetchSeconds = options->prefetch_seconds;
        // Per-video shape overrides (unset → cache-level default).
        config.videoStorageMode = videoShapeFromAbi(options->video_storage_mode);
        config.videoEvictionMode = videoShapeFromAbi(options->video_eviction_mode);
        config.chunkSizeBytes = options->chunk_size_bytes;
        // Per-session fetch-ahead window (seconds → ms). 0 = unset → default.
        if (options->fetch_ahead_seconds > 0) {
            config.prefetchWindowMs = options->fetch_ahead_seconds * 1000;
        }
    } else if (cache_strategy) {
        config.cacheStrategy = cache_strategy;
    }

    // NOTE: no ensureIndexEntry() here - createStreamingSession() now owns
    // entry creation + option application (TTL/tags/headers/signed-URL/etc).
    auto session = cast(cache)->createStreamingSession(cacheKey, url, config);
    auto* wrapper = new SessionWrapper{std::move(session)};
    return static_cast<mc_session_t>(wrapper);
    MC_CAPI_EXIT("mc_create_session_opts", nullptr);
}

mc_session_t mc_create_session(mc_cache_t cache, const char* cacheKey, const char* url,
                               int download_mode, const char* cache_strategy) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_create_session", "null-handle", nullptr);
    return mc_create_session_opts(cache, cacheKey, url, download_mode, cache_strategy,
                                  nullptr);
    MC_CAPI_EXIT("mc_create_session", nullptr);
}

void mc_prefetch_stream(mc_cache_t cache, const char* cacheKey, const char* url,
                        int64_t prefetch_bytes, int64_t prefetch_seconds,
                        const mc_get_options_t* options,
                        int variant_preference, int64_t max_bitrate) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_prefetch_stream", "null-handle");
    if (!cache || !cacheKey || !url) return;

    // Build the same StreamingConfig as mc_create_session_opts (entry policy,
    // storage shape, strategy) - prefetchStream just drives the warm detached.
    StreamingConfig config;
    config.downloadMode = DownloadMode::Progressive;  // feed warm is always progressive
    if (options) {
        config.requestOptions = optsFromCWithRetry(cast(cache), options);
        config.cacheStrategy = config.requestOptions.strategy;
        config.prefetchBytes = options->prefetch_bytes;
        config.prefetchSeconds = options->prefetch_seconds;
        config.videoStorageMode = videoShapeFromAbi(options->video_storage_mode);
        config.videoEvictionMode = videoShapeFromAbi(options->video_eviction_mode);
        config.chunkSizeBytes = options->chunk_size_bytes;
    }

    cast(cache)->prefetchStream(cacheKey, url, prefetch_bytes, prefetch_seconds,
                                std::move(config), variant_preference,
                                max_bitrate);
    MC_CAPI_EXIT_VOID("mc_prefetch_stream");
}

void mc_destroy_session(mc_session_t session) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(session != nullptr, "mc_destroy_session", "null-handle");
    delete castSession(session);
    MC_CAPI_EXIT_VOID("mc_destroy_session");
}

int mc_read_blocking(mc_cache_t cache, const char* cacheKey, int64_t fromBytes, int64_t toBytes,
                     uint8_t* buffer, size_t buffer_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_read_blocking", "null-handle", -1);
    return cast(cache)->readBlockingInto(cacheKey, fromBytes, toBytes, buffer, buffer_size);
    MC_CAPI_EXIT("mc_read_blocking", -1);
}

int mc_session_read_blocking(mc_cache_t cache, mc_session_t session, int64_t fromBytes,
                             int64_t toBytes, uint8_t* buffer, size_t buffer_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr && session != nullptr, "mc_session_read_blocking",
                    "null-handle", -1);
    return cast(cache)->readSessionBlockingInto(*castSession(session)->session, fromBytes,
                                                toBytes, buffer, buffer_size);
    MC_CAPI_EXIT("mc_session_read_blocking", -1);
}

int64_t mc_session_total_size(mc_session_t session) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(session != nullptr, "mc_session_total_size", "null-handle", -1);
    return castSession(session)->session->totalSize();
    MC_CAPI_EXIT("mc_session_total_size", -1);
}

void mc_request_range(mc_session_t session, int64_t fromBytes, int64_t toBytes) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(session != nullptr, "mc_request_range", "null-handle");
    castSession(session)->session->requestRange(fromBytes, toBytes);
    MC_CAPI_EXIT_VOID("mc_request_range");
}

void mc_session_player_idle(mc_session_t session) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(session != nullptr, "mc_session_player_idle", "null-handle");
    castSession(session)->session->playerIdle();
    MC_CAPI_EXIT_VOID("mc_session_player_idle");
}

int64_t mc_session_prefetch_seconds(mc_session_t session, int64_t seconds) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(session != nullptr, "mc_session_prefetch_seconds", "null-handle", 0);
    if (seconds <= 0) return 0;
    auto* s = castSession(session)->session.get();
    const int64_t bytes = resolvePrefetchSecondsToBytes(seconds, s->totalSize(), s->tracks());
    if (bytes > 0) {
        s->requestRange(0, bytes);
    }
    return bytes;
    MC_CAPI_EXIT("mc_session_prefetch_seconds", 0);
}

// --- Total Size ---

int64_t mc_get_total_size(mc_cache_t cache, const char* cacheKey) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_total_size", "null-handle", -1);
    return cast(cache)->getTotalSize(cacheKey);
    MC_CAPI_EXIT("mc_get_total_size", -1);
}

// --- Buffered Ranges ---

int mc_get_buffered_ranges(mc_cache_t cache, const char* cacheKey,
                           int64_t* out_ranges, int max_ranges) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_buffered_ranges", "null-handle", -1);
    auto ranges = cast(cache)->getBufferedRanges(cacheKey);
    int count = static_cast<int>(std::min(static_cast<size_t>(max_ranges), ranges.size()));
    for (int i = 0; i < count; ++i) {
        out_ranges[i * 2]     = ranges[i].fromBytes;
        out_ranges[i * 2 + 1] = ranges[i].toBytes;
    }
    return count;
    MC_CAPI_EXIT("mc_get_buffered_ranges", -1);
}

// --- Downloads ---

void mc_enqueue_download(mc_cache_t cache, const char* cacheKey, const char* url,
                         int64_t from_bytes, int64_t to_bytes, int priority) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_enqueue_download", "null-handle");
    ensureIndexEntry(cast(cache), cacheKey, url);
    DownloadRequest req;
    req.cacheKey = cacheKey;
    req.url = url;
    req.fromBytes = from_bytes;
    req.toBytes = to_bytes;
    req.priority = intToPriority(priority);
    cast(cache)->downloadManager().enqueue(req);
    MC_CAPI_EXIT_VOID("mc_enqueue_download");
}

void mc_cancel_download(mc_cache_t cache, const char* cacheKey) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_cancel_download", "null-handle");
    cast(cache)->cancelDownload(cacheKey);
    MC_CAPI_EXIT_VOID("mc_cancel_download");
}

void mc_cancel_download_request(mc_cache_t cache, const char* cacheKey, uint64_t request_id) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_cancel_download_request", "null-handle");
    cast(cache)->cancelDownload(cacheKey, request_id);
    MC_CAPI_EXIT_VOID("mc_cancel_download_request");
}

// --- Stats ---

mc_stats_t mc_get_stats(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_stats", "null-handle", mc_stats_t{});
    auto s = cast(cache)->stats();
    mc_stats_t out;
    out.total_size_bytes = s.totalSizeBytes;
    out.max_size_bytes = s.maxSizeBytes;
    out.entry_count = s.entryCount;
    out.active_downloads = s.activeDownloads;
    out.queued_downloads = s.queuedDownloads;
    return out;
    MC_CAPI_EXIT("mc_get_stats", mc_stats_t{});
}

int64_t mc_get_fetch_ahead_ms(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_fetch_ahead_ms", "null-handle", 0);
    return cast(cache)->videoPrefetchDefaults().bufferAheadMs;
    MC_CAPI_EXIT("mc_get_fetch_ahead_ms", 0);
}

// --- Metrics ---

mc_metrics_t mc_get_metrics(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_metrics", "null-handle", mc_metrics_t{});
    CacheMetrics m = cast(cache)->getMetrics();
    mc_metrics_t out;
    out.total_requests = m.totalRequests;
    out.cache_hits = m.cacheHits;
    out.cache_misses = m.cacheMisses;
    out.hit_rate = m.hitRate;
    out.total_bytes_downloaded = m.totalBytesDownloaded;
    out.total_bytes_served_from_cache = m.totalBytesServedFromCache;
    out.bandwidth_saved = m.bandwidthSaved;
    out.bandwidth_saved_percent = m.bandwidthSavedPercent;
    out.avg_cache_latency_ms = m.avgCacheLatencyMs;
    out.avg_network_latency_ms = m.avgNetworkLatencyMs;
    out.total_errors = m.totalErrors;
    out.failed_downloads = m.failedDownloads;
    out.active_downloads = m.activeDownloads;
    out.completed_downloads = m.completedDownloads;
    out.total_retries = m.totalRetries;
    out.queued_downloads = cast(cache)->stats().queuedDownloads;
    out.suppressed_requests = m.suppressedRequests;
    out.active_failures = m.activeFailures;
    return out;
    MC_CAPI_EXIT("mc_get_metrics", mc_metrics_t{});
}

char* mc_get_failure_json(mc_cache_t cache, const char* url_or_cache_key) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_failure_json", "null-handle", nullptr);
    MC_CAPI_REQUIRE(url_or_cache_key != nullptr, "mc_get_failure_json", "null-url", nullptr);
    auto record = cast(cache)->getFailure(url_or_cache_key);
    // NULL rather than an empty object: "nothing is remembered" and "a record
    // with default fields" are different answers, and a caller deciding whether
    // to show a retry countdown needs to tell them apart.
    if (!record.has_value()) return nullptr;
    nlohmann::json j{
        {"status", record->status},
        {"errorCode", record->errorCode},
        {"reason", record->reason},
        {"firstFailedAt", record->firstFailedAt},
        {"lastFailedAt", record->lastFailedAt},
        {"consecutive", record->consecutive},
        {"suppressUntil", record->suppressUntil},
        {"suppressedHits", record->suppressedHits},
    };
    return dupOrNull(j.dump(), /*nullWhenEmpty=*/false);
    MC_CAPI_EXIT("mc_get_failure_json", nullptr);
}

void mc_free_string(char* s) {
    // malloc'd by `dupOrNull`, so free() is the correct pair - same contract as
    // `mc_event_free`'s members.
    std::free(s);
}

int mc_clear_failure(mc_cache_t cache, const char* url_or_cache_key) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_clear_failure", "null-handle", 0);
    MC_CAPI_REQUIRE(url_or_cache_key != nullptr, "mc_clear_failure", "null-url", 0);
    return cast(cache)->clearFailure(url_or_cache_key) ? 1 : 0;
    MC_CAPI_EXIT("mc_clear_failure", 0);
}

int mc_clear_failures(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_clear_failures", "null-handle", 0);
    return cast(cache)->clearFailures();
    MC_CAPI_EXIT("mc_clear_failures", 0);
}

void mc_reset_metrics(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_reset_metrics", "null-handle");
    cast(cache)->resetMetrics();
    MC_CAPI_EXIT_VOID("mc_reset_metrics");
}

// --- Audit ---

int mc_list_all(mc_cache_t cache, mc_entry_t* entries, int max_entries) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_list_all", "null-handle", -1);
    thread_local std::vector<std::string> keyStrings;
    thread_local std::vector<std::string> urlStrings;
    thread_local std::vector<std::string> evGranStrings;
    thread_local std::vector<std::string> filenameStrings;
    thread_local std::vector<EntryStrBuf> defaultStrings;

    auto all = cast(cache)->listAll();
    int count = static_cast<int>(std::min(static_cast<size_t>(max_entries), all.size()));

    keyStrings.resize(count);
    urlStrings.resize(count);
    evGranStrings.resize(count);
    filenameStrings.resize(count);
    defaultStrings.assign(count, EntryStrBuf{});

    for (int i = 0; i < count; ++i) {
        keyStrings[i] = all[i].cacheKey;
        urlStrings[i] = all[i].url;

        entries[i].cache_key = keyStrings[i].c_str();
        entries[i].url = urlStrings[i].c_str();
        entries[i].total_size = all[i].totalSize;
        entries[i].cached_bytes = all[i].cachedBytes;
        entries[i].complete = all[i].complete ? 1 : 0;
        entries[i].created_at = all[i].createdAt;
        entries[i].last_accessed_at = all[i].lastAccessedAt;
        entries[i].expires_at = all[i].expiresAt;
        entries[i].pinned = all[i].pinned ? 1 : 0;
        entries[i].chunk_index = all[i].chunkIndex;
        // For parent entries, compute chunk/cached chunk counts
        if (!all[i].evictionGranularity.empty()) {
            auto chunks = cast(cache)->listChunks(all[i].cacheKey);
            entries[i].cached_chunk_count = static_cast<int>(chunks.size());
            if (all[i].totalSize > 0 && all[i].chunkType == "progressive" &&
                all[i].segmentSize > 0) {
                // Expected count comes from the size the bytes were actually
                // chunked at, which is stamped on the entry at first write.
                entries[i].chunk_count = static_cast<int>(
                    (all[i].totalSize + all[i].segmentSize - 1) / all[i].segmentSize);
            } else {
                entries[i].chunk_count = entries[i].cached_chunk_count;
            }
        } else {
            entries[i].chunk_count = 0;
            entries[i].cached_chunk_count = 0;
        }
        evGranStrings[i] = all[i].evictionGranularity;
        entries[i].video_eviction_mode = evGranStrings[i].empty() ? nullptr : evGranStrings[i].c_str();
        filenameStrings[i] = all[i].filename;
        entries[i].filename = filenameStrings[i].empty() ? nullptr : filenameStrings[i].c_str();
        fillEntryRequestDefaults(entries[i], all[i], defaultStrings[i]);
    }
    return count;
    MC_CAPI_EXIT("mc_list_all", -1);
}

int mc_entry_count(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_entry_count", "null-handle", -1);
    return static_cast<int>(cast(cache)->listAll().size());
    MC_CAPI_EXIT("mc_entry_count", -1);
}

int mc_get_entry(mc_cache_t cache, const char* cacheKey, mc_entry_t* entry) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_entry", "null-handle", 0);
    thread_local std::string cacheKeyStr;
    thread_local std::string urlStr;
    thread_local std::string evGranStr;
    thread_local std::string filenameStr;
    thread_local EntryStrBuf defaultStr;

    auto opt = cast(cache)->getMetadata(cacheKey);
    if (!opt.has_value()) return 0;

    const auto& e = *opt;
    cacheKeyStr = e.cacheKey;
    urlStr = e.url;

    entry->cache_key = cacheKeyStr.c_str();
    entry->url = urlStr.c_str();
    entry->total_size = e.totalSize;
    entry->cached_bytes = e.cachedBytes;
    entry->complete = e.complete ? 1 : 0;
    entry->created_at = e.createdAt;
    entry->last_accessed_at = e.lastAccessedAt;
    entry->expires_at = e.expiresAt;
    entry->pinned = e.pinned ? 1 : 0;
    entry->chunk_index = e.chunkIndex;

    if (!e.evictionGranularity.empty()) {
        auto chunks = cast(cache)->listChunks(e.cacheKey);
        entry->cached_chunk_count = static_cast<int>(chunks.size());
        if (e.totalSize > 0 && e.chunkType == "progressive" && e.segmentSize > 0) {
            entry->chunk_count =
                static_cast<int>((e.totalSize + e.segmentSize - 1) / e.segmentSize);
        } else {
            entry->chunk_count = entry->cached_chunk_count;
        }
    } else {
        entry->chunk_count = 0;
        entry->cached_chunk_count = 0;
    }

    evGranStr = e.evictionGranularity;
    entry->video_eviction_mode = evGranStr.empty() ? nullptr : evGranStr.c_str();
    filenameStr = e.filename;
    entry->filename = filenameStr.empty() ? nullptr : filenameStr.c_str();

    defaultStr = EntryStrBuf{};
    fillEntryRequestDefaults(*entry, e, defaultStr);

    return 1;
    MC_CAPI_EXIT("mc_get_entry", 0);
}

// --- Sync ---

mc_sync_result_t mc_sync(mc_cache_t cache, int remove_orphans) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_sync", "null-handle", mc_sync_result_t{});
    // Negative = "I didn't say", so the cache's own sync_remove_orphaned_files
    // decides. Lets a binding forward its host's nil straight through instead of
    // having to remember the config it passed to mc_create.
    std::optional<bool> removeOrphans;
    if (remove_orphans >= 0) removeOrphans = (remove_orphans != 0);
    SyncResult r = cast(cache)->sync(removeOrphans);
    mc_sync_result_t out;
    out.orphaned_entries = static_cast<int>(r.orphanedEntries.size());
    out.orphaned_files = static_cast<int>(r.orphanedFiles.size());
    out.removed_files = r.removedOrphanedFiles;
    out.repaired_entries = r.repairedEntries;
    return out;
    MC_CAPI_EXIT("mc_sync", mc_sync_result_t{});
}

int mc_wait_for_startup_sync(mc_cache_t cache, int64_t timeout_ms) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_wait_for_startup_sync", "null-handle", 0);
    return cast(cache)->waitForStartupSync(timeout_ms) ? 1 : 0;
    MC_CAPI_EXIT("mc_wait_for_startup_sync", 0);
}

void mc_flush_index(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_flush_index", "null-handle");
    cast(cache)->flushIndex();
    MC_CAPI_EXIT_VOID("mc_flush_index");
}

// --- Sweep & Activity ---

void mc_mark_active(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_mark_active", "null-handle");
    cast(cache)->markActive();
    MC_CAPI_EXIT_VOID("mc_mark_active");
}

int mc_run_proactive_sweep(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_run_proactive_sweep", "null-handle", -1);
    return cast(cache)->runProactiveSweep();
    MC_CAPI_EXIT("mc_run_proactive_sweep", -1);
}

int mc_run_idle_sweep(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_run_idle_sweep", "null-handle", -1);
    return cast(cache)->runIdleSweep();
    MC_CAPI_EXIT("mc_run_idle_sweep", -1);
}

int mc_run_background_sweep(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_run_background_sweep", "null-handle", -1);
    return cast(cache)->runBackgroundSweep();
    MC_CAPI_EXIT("mc_run_background_sweep", -1);
}

int64_t mc_check_storage_pressure(mc_cache_t cache, int64_t device_free_bytes,
                                  int signalled) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_check_storage_pressure", "null-handle", 0);
    return cast(cache)->checkStoragePressure(device_free_bytes, signalled != 0);
    MC_CAPI_EXIT("mc_check_storage_pressure", 0);
}

void mc_cancel_all_downloads(mc_cache_t cache) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_cancel_all_downloads", "null-handle");
    cast(cache)->cancelAllDownloads();
    MC_CAPI_EXIT_VOID("mc_cancel_all_downloads");
}

void mc_pin(mc_cache_t cache, const char* cacheKey) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_pin", "null-handle");
    cast(cache)->pin(cacheKey);
    MC_CAPI_EXIT_VOID("mc_pin");
}

void mc_unpin(mc_cache_t cache, const char* cacheKey) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_unpin", "null-handle");
    cast(cache)->unpin(cacheKey);
    MC_CAPI_EXIT_VOID("mc_unpin");
}

int mc_set_video_eviction_mode(mc_cache_t cache, const char* cacheKey, int mode) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_set_video_eviction_mode", "null-handle", 0);
    if (!cacheKey) return 0;
    const auto shape = videoShapeFromAbi(mode);
    if (!shape.has_value()) return 0;
    return cast(cache)->setVideoEvictionMode(cacheKey, *shape) ? 1 : 0;
    MC_CAPI_EXIT("mc_set_video_eviction_mode", 0);
}

int mc_list_chunks(mc_cache_t cache, const char* cacheKey, mc_entry_t* entries, int max_entries) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_list_chunks", "null-handle", -1);
    thread_local std::vector<std::string> chunkKeyStrings;
    thread_local std::vector<std::string> chunkUrlStrings;
    thread_local std::vector<std::string> chunkFilenameStrings;

    auto all = cast(cache)->listChunks(cacheKey ? cacheKey : "");
    int count = static_cast<int>(std::min(static_cast<size_t>(max_entries), all.size()));

    chunkKeyStrings.resize(count);
    chunkUrlStrings.resize(count);
    chunkFilenameStrings.resize(count);

    for (int i = 0; i < count; ++i) {
        chunkKeyStrings[i] = all[i].cacheKey;
        chunkUrlStrings[i] = all[i].url;
        chunkFilenameStrings[i] = all[i].filename;

        entries[i].cache_key = chunkKeyStrings[i].c_str();
        entries[i].url = chunkUrlStrings[i].c_str();
        entries[i].total_size = all[i].totalSize;
        entries[i].cached_bytes = all[i].cachedBytes;
        entries[i].complete = all[i].complete ? 1 : 0;
        entries[i].created_at = all[i].createdAt;
        entries[i].last_accessed_at = all[i].lastAccessedAt;
        entries[i].expires_at = all[i].expiresAt;
        entries[i].pinned = all[i].pinned ? 1 : 0;
        entries[i].chunk_index = all[i].chunkIndex;
        entries[i].chunk_count = 0;
        entries[i].cached_chunk_count = 0;
        entries[i].video_eviction_mode = nullptr;
        entries[i].filename = chunkFilenameStrings[i].empty() ? nullptr : chunkFilenameStrings[i].c_str();
        // Chunks don't carry persisted request defaults - clear so callers
        // see consistent NULL/-1 sentinels rather than uninitialized memory.
        entries[i].strategy = nullptr;
        entries[i].priority_default = -1;
        entries[i].ignore_server_headers = -1;
        entries[i].include_query_string = -1;
        entries[i].refetchable = 0;
        entries[i].credentials = nullptr;
        entries[i].naming = nullptr;
        entries[i].version = nullptr;
        entries[i].retry_config_json = nullptr;
        entries[i].request_headers_json = nullptr;
        entries[i].tags_json = nullptr;
    }
    return count;
    MC_CAPI_EXIT("mc_list_chunks", -1);
}

// --- Composite / members ---

void mc_composite_write_member(mc_cache_t cache, const char* parent_cache_key,
                               const char* member_id, const uint8_t* data,
                               int64_t size, int64_t ttl_sec) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_composite_write_member", "null-handle");
    if (!cache || !parent_cache_key || !member_id) return;
    cast(cache)->compositeStore().writeMember(
        parent_cache_key, member_id, data, data ? static_cast<size_t>(size) : 0,
        ttl_sec);
    MC_CAPI_EXIT_VOID("mc_composite_write_member");
}

int mc_composite_read_member(mc_cache_t cache, const char* parent_cache_key,
                             const char* member_id, uint8_t* buffer,
                             size_t buffer_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_composite_read_member", "null-handle", -1);
    if (!cache || !parent_cache_key || !member_id || !buffer) return -1;
    auto bytes = cast(cache)->compositeStore().readMember(parent_cache_key, member_id);
    if (!bytes) return -1;
    size_t n = std::min(bytes->size(), buffer_size);
    if (n > 0) std::memcpy(buffer, bytes->data(), n);
    return static_cast<int>(n);
    MC_CAPI_EXIT("mc_composite_read_member", -1);
}

int mc_composite_has_member(mc_cache_t cache, const char* parent_cache_key,
                            const char* member_id) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_composite_has_member", "null-handle", 0);
    if (!cache || !parent_cache_key || !member_id) return 0;
    return cast(cache)->compositeStore().hasMember(parent_cache_key, member_id) ? 1 : 0;
    MC_CAPI_EXIT("mc_composite_has_member", 0);
}

int mc_composite_list_members(mc_cache_t cache, const char* parent_cache_key,
                              mc_member_t* out, int max) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_composite_list_members", "null-handle", -1);
    if (!cache || !parent_cache_key || !out || max <= 0) return 0;
    thread_local std::vector<std::string> idStrings;

    auto members = cast(cache)->compositeStore().listMembers(parent_cache_key);
    int count = static_cast<int>(
        std::min(static_cast<size_t>(max), members.size()));

    idStrings.resize(count);
    for (int i = 0; i < count; ++i) {
        idStrings[i] = members[i].id;
        out[i].id = idStrings[i].c_str();
        out[i].offset = members[i].offset;
        out[i].len = members[i].len;
        out[i].present = members[i].present ? 1 : 0;
    }
    return count;
    MC_CAPI_EXIT("mc_composite_list_members", -1);
}

void mc_composite_evict_member(mc_cache_t cache, const char* parent_cache_key,
                               const char* member_id) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_composite_evict_member", "null-handle");
    if (!cache || !parent_cache_key || !member_id) return;
    cast(cache)->compositeStore().evictMember(parent_cache_key, member_id);
    MC_CAPI_EXIT_VOID("mc_composite_evict_member");
}

int mc_composite_byte_range_member_id(const char* url, int64_t fromBytes,
                                      int64_t toBytes, char* buffer,
                                      size_t buffer_size) {
    MC_CAPI_ENTER();
    std::string id = CompositeStore::byteRangeMemberId(url ? url : "", fromBytes, toBytes);
    if (buffer && buffer_size > 0) {
        size_t n = std::min(id.size(), buffer_size - 1);
        std::memcpy(buffer, id.data(), n);
        buffer[n] = '\0';
    }
    return static_cast<int>(id.size());
    MC_CAPI_EXIT("mc_composite_byte_range_member_id", -1);
}

// --- Composite Layer-1 offset-addressed chunks ---

void mc_composite_write_chunk(mc_cache_t cache, const char* cacheKey, int64_t offset,
                              const uint8_t* data, int64_t size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_composite_write_chunk", "null-handle");
    if (!cache || !cacheKey || !data || offset < 0 || size <= 0) return;
    auto& store = cast(cache)->rangeStore();
    store.writeRange(cacheKey, offset, data, static_cast<size_t>(size));
    store.persistIndex(cacheKey);
    MC_CAPI_EXIT_VOID("mc_composite_write_chunk");
}

int mc_composite_read_chunk(mc_cache_t cache, const char* cacheKey, int64_t offset,
                            int64_t length, uint8_t* buffer, size_t buffer_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_composite_read_chunk", "null-handle", -1);
    if (!cache || !cacheKey || !buffer || offset < 0 || length <= 0) return -1;
    // Non-blocking, present-or-null read (matches the web composite readChunk
    // and mc_composite_read_member) - NOT readBlockingInto, which would block
    // waiting for an in-flight streaming download to cover the window.
    auto bytes = cast(cache)->rangeStore().readRange(cacheKey, offset, offset + length);
    if (!bytes) return -1;
    size_t n = std::min(bytes->size(), buffer_size);
    if (n > 0) std::memcpy(buffer, bytes->data(), n);
    return static_cast<int>(n);
    MC_CAPI_EXIT("mc_composite_read_chunk", -1);
}

int mc_composite_get_ranges(mc_cache_t cache, const char* cacheKey,
                            int64_t* out_ranges, int max_ranges) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_composite_get_ranges", "null-handle", -1);
    if (!cache || !cacheKey || !out_ranges || max_ranges <= 0) return 0;
    auto ranges = cast(cache)->getBufferedRanges(cacheKey);
    int count = static_cast<int>(
        std::min(static_cast<size_t>(max_ranges), ranges.size()));
    for (int i = 0; i < count; ++i) {
        out_ranges[i * 2]     = ranges[i].fromBytes;
        out_ranges[i * 2 + 1] = ranges[i].toBytes;
    }
    return count;
    MC_CAPI_EXIT("mc_composite_get_ranges", -1);
}

void mc_composite_evict_chunk(mc_cache_t cache, const char* cacheKey, int64_t offset,
                              int64_t length) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_composite_evict_chunk", "null-handle");
    if (!cache || !cacheKey || offset < 0 || length <= 0) return;
    auto& store = cast(cache)->rangeStore();
    store.deleteRange(cacheKey, offset, offset + length);
    store.persistIndex(cacheKey);
    MC_CAPI_EXIT_VOID("mc_composite_evict_chunk");
}

// --- VideoMemberStore (per-video Layer 2) ---

namespace {

struct VideoMemberWrapper {
    std::unique_ptr<VideoMemberStore> store;
};

VideoMemberStore* castVms(mc_video_member_t v) {
    return v ? static_cast<VideoMemberWrapper*>(v)->store.get() : nullptr;
}

// (from_bytes < 0) → no range. (to_bytes > from_bytes) → closed [fromBytes,toBytes);
// otherwise open-ended ("#fromBytes-").
std::optional<MemberByteRange> vmsRangeFromC(int64_t fromBytes, int64_t toBytes) {
    if (fromBytes < 0) return std::nullopt;
    MemberByteRange r;
    r.fromBytes = fromBytes;
    if (toBytes > fromBytes) {
        r.toBytes = toBytes;
        r.hasToBytes = true;
    }
    return r;
}

// snprintf-style string copy: NUL-terminates, returns the full length.
int vmsWriteStr(const std::string& s, char* buffer, size_t buffer_size) {
    if (buffer && buffer_size > 0) {
        size_t n = std::min(s.size(), buffer_size - 1);
        std::memcpy(buffer, s.data(), n);
        buffer[n] = '\0';
    }
    return static_cast<int>(s.size());
}

// Copy bytes (up to buffer_size, no NUL); returns the full byte length.
int vmsWriteBytes(const std::vector<uint8_t>& bytes, uint8_t* buffer,
                  size_t buffer_size) {
    if (buffer && buffer_size > 0) {
        size_t n = std::min(bytes.size(), buffer_size);
        if (n > 0) std::memcpy(buffer, bytes.data(), n);
    }
    return static_cast<int>(bytes.size());
}

}  // namespace

mc_video_member_t mc_video_member_create(mc_cache_t cache,
                                         const mc_video_member_config_t* config) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_video_member_create", "null-handle", nullptr);
    if (!cache || !config) return nullptr;

    VideoMemberStoreConfig cfg;
    if (config->strategy) cfg.strategy = config->strategy;
    cfg.manifestTtl = config->manifest_ttl_sec;
    cfg.segmentTtl = config->segment_ttl_sec;
    cfg.keyTtl = config->key_ttl_sec;
    if (config->header_count > 0 && config->header_keys && config->header_values) {
        for (int i = 0; i < config->header_count; ++i) {
            if (config->header_keys[i] && config->header_values[i]) {
                cfg.headers[config->header_keys[i]] = config->header_values[i];
            }
        }
    }
    cfg.includeQueryString = config->include_query_string != 0;
    if (config->cache_key && *config->cache_key) cfg.cacheKey = config->cache_key;
    // Adaptive members are always segment-stored - the manifest has already
    // split them - so only the eviction unit is a caller choice.
    cfg.storageMode = VideoStorageMode::Segmented;
    cfg.videoEvictionMode = videoShapeFromAbi(config->video_eviction_mode);
    cfg.segmentSize = config->chunk_size_bytes;
    if (config->format) cfg.format = config->format;
    if (config->resolve_signed_url) {
        auto cb = config->resolve_signed_url;
        auto ctx = config->resolve_signed_url_ctx;
        cfg.resolveSignedUrl = [cb, ctx](const std::string& cacheKey) -> SignedUrlResult {
            char buf[4096];
            int64_t expiresAt = cb(cacheKey.c_str(), buf, sizeof(buf), ctx);
            if (expiresAt < 0) return {};
            return { std::string(buf), expiresAt };
        };
    }
    // else: cfg.resolveSignedUrl left empty - MediaCache::createVideoMemberStore
    // inherits the cache-level resolver.

    // Parent-entry request defaults (mirror optsFromC / mc_get). Straight
    // through, so `0` keeps meaning "expire immediately" here as it does on
    // every other TTL: an expired parent still matters, since it is what makes
    // the next read revalidate the manifest. Callers get the unset value from
    // mc_video_member_config_init rather than from zero-init.
    cfg.ttl = config->ttl_sec;
    for (int i = 0; i < config->tag_count && config->tags; ++i) {
        if (config->tags[i]) cfg.tags.emplace_back(config->tags[i]);
    }
    cfg.pinned = config->pinned != 0;
    if (config->priority >= 0 && config->priority <= 3) {
        cfg.priority = intToPriority(config->priority);
        cfg.prioritySet = true;
    } else {
        cfg.prioritySet = (config->priority_set != 0);
    }
    if (config->credentials && *config->credentials) {
        cfg.credentials = config->credentials;
    }
    if (config->version && *config->version) {
        cfg.version = config->version;
    }
    // Tristate mirror (zero-init safe): 0 → unset, like optsFromC.
    cfg.ignoreServerHeadersTri = (config->ignore_server_headers != 0) ? 1 : -1;
    if (config->retry_config_json && *config->retry_config_json) {
        RetryPolicy merged = cast(cache)->retryPolicy();
        if (parseRetryPolicyJsonC(config->retry_config_json, merged)) {
            cfg.retry = merged;
        }
    }
    cfg.timeouts = timeoutsFromC(config->connect_timeout_ms, config->stall_timeout_ms);

    auto* wrapper = new VideoMemberWrapper{
        cast(cache)->createVideoMemberStore(std::move(cfg))};
    return static_cast<mc_video_member_t>(wrapper);
    MC_CAPI_EXIT("mc_video_member_create", nullptr);
}

void mc_video_member_destroy(mc_video_member_t vms) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(vms != nullptr, "mc_video_member_destroy", "null-handle");
    delete static_cast<VideoMemberWrapper*>(vms);
    MC_CAPI_EXIT_VOID("mc_video_member_destroy");
}

void mc_video_member_note(mc_video_member_t vms, const char* url, int is_manifest) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return;
    v->note(url, is_manifest != 0);
    MC_CAPI_EXIT_VOID("mc_video_member_note");
}

int mc_video_member_parent_cache_key(mc_video_member_t vms, char* buffer,
                               size_t buffer_size) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v) return 0;
    return vmsWriteStr(v->parentCacheKey(), buffer, buffer_size);
    MC_CAPI_EXIT("mc_video_member_parent_key", -1);
}

int mc_video_member_id(mc_video_member_t vms, const char* url,
                       int64_t from_bytes, int64_t to_bytes, char* buffer,
                       size_t buffer_size) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return 0;
    return vmsWriteStr(v->memberId(url, vmsRangeFromC(from_bytes, to_bytes)),
                       buffer, buffer_size);
    MC_CAPI_EXIT("mc_video_member_id", -1);
}

int mc_video_member_read(mc_video_member_t vms, const char* url,
                         int64_t from_bytes, int64_t to_bytes, uint8_t* buffer,
                         size_t buffer_size) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return -1;
    auto bytes = v->read(url, vmsRangeFromC(from_bytes, to_bytes));
    if (!bytes) return -1;
    return vmsWriteBytes(*bytes, buffer, buffer_size);
    MC_CAPI_EXIT("mc_video_member_read", -1);
}

void mc_video_member_write(mc_video_member_t vms, const char* url,
                           const uint8_t* data, int64_t size,
                           mc_member_kind_t kind, int64_t from_bytes,
                           int64_t to_bytes) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return;
    v->write(url, data, data ? static_cast<size_t>(size) : 0,
             static_cast<MemberKind>(kind),
             vmsRangeFromC(from_bytes, to_bytes));
    MC_CAPI_EXIT_VOID("mc_video_member_write");
}

int mc_video_member_fetch_through(mc_video_member_t vms, const char* url,
                                  mc_member_kind_t kind, int64_t from_bytes,
                                  int64_t to_bytes, uint8_t* buffer,
                                  size_t buffer_size) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return -1;
    MemberFetchOptions opts;
    opts.range = vmsRangeFromC(from_bytes, to_bytes);
    // MemberHttpError / cache-only miss / no HTTP client all land in the
    // boundary guard below, which returns -1 and records why.
    auto bytes = v->fetchThrough(url, static_cast<MemberKind>(kind), opts);
    return vmsWriteBytes(bytes, buffer, buffer_size);
    MC_CAPI_EXIT("mc_video_member_fetch_through", -1);
}

int mc_video_member_sign_url(mc_video_member_t vms, const char* url,
                             int force_refresh, char* buffer, size_t buffer_size) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return 0;
    return vmsWriteStr(v->signUrl(url, force_refresh != 0), buffer, buffer_size);
    MC_CAPI_EXIT("mc_video_member_sign_url", -1);
}

void mc_video_member_invalidate_signed_url(mc_video_member_t vms, const char* url) {
    MC_CAPI_ENTER();
    auto* v = castVms(vms);
    if (!v || !url) return;
    v->invalidateSignedUrl(url);
    MC_CAPI_EXIT_VOID("mc_video_member_invalidate_signed_url");
}

int mc_warm_video_section(mc_cache_t cache, mc_video_member_t vms,
                          const char* manifest_url, double from_sec,
                          double to_sec, int variant_preference,
                          int64_t max_bitrate, int* out_members_warmed,
                          int* out_members_failed) {
    MC_CAPI_ENTER();
    auto* mc = cast(cache);
    auto* v = castVms(vms);
    if (!mc || !v || !manifest_url) return -1;
    {
        MediaCache::VariantSelector sel;
        switch (variant_preference) {
            case MC_VARIANT_LOWEST:
                sel.preference = MediaCache::VariantPreference::Lowest;
                break;
            case MC_VARIANT_BITRATE_CAP:
                sel.preference = MediaCache::VariantPreference::BitrateCap;
                sel.maxBitrate = max_bitrate;
                break;
            default:
                sel.preference = MediaCache::VariantPreference::Highest;
                break;
        }
        auto r = mc->warmVideoSection(*v, manifest_url, from_sec, to_sec, sel);
        if (out_members_warmed) *out_members_warmed = r.membersWarmed;
        if (out_members_failed) *out_members_failed = r.membersFailed;
        return 0;
    }
    MC_CAPI_EXIT("mc_warm_video_section", -1);
}

// --- Events ---

int mc_on_event(mc_cache_t cache, int event_type, mc_event_callback_t callback,
                void* user_data) {
    MC_CAPI_ENTER();
    auto* mc = cast(cache);
    if (!mc || !callback) return -1;
    EventType et = static_cast<EventType>(event_type);
    auto unsub = mc->on(et, [callback, user_data](const CacheEvent& ev) {
        invokeCallback(callback, user_data, ev);
    });
    return storeUnsub(mc, std::move(unsub));
    MC_CAPI_EXIT("mc_on_event", -1);
}

int mc_on_event_for_cache_key(mc_cache_t cache, int event_type, const char* cacheKey,
                        mc_event_callback_t callback, void* user_data) {
    MC_CAPI_ENTER();
    auto* mc = cast(cache);
    if (!mc || !callback || !cacheKey) return -1;
    EventType et = static_cast<EventType>(event_type);
    auto unsub = mc->eventEmitter().onForCacheKey(et, cacheKey,
        [callback, user_data](const CacheEvent& ev) {
            invokeCallback(callback, user_data, ev);
        });
    return storeUnsub(mc, std::move(unsub));
    MC_CAPI_EXIT("mc_on_event_for_key", -1);
}

int mc_on_event_owned(mc_cache_t cache, int event_type,
                      mc_event_callback_t callback, void* user_data) {
    MC_CAPI_ENTER();
    auto* mc = cast(cache);
    if (!mc || !callback) return -1;
    EventType et = static_cast<EventType>(event_type);
    auto unsub = mc->on(et, [callback, user_data](const CacheEvent& ev) {
        invokeCallbackOwned(callback, user_data, ev);
    });
    return storeUnsub(mc, std::move(unsub));
    MC_CAPI_EXIT("mc_on_event_owned", -1);
}

void mc_event_free(mc_event_t* ev) {
    MC_CAPI_ENTER();
    if (!ev) return;
    // key/reason were malloc'd by invokeCallbackOwned; cast away const to free.
    std::free(const_cast<char*>(ev->cache_key));
    std::free(const_cast<char*>(ev->reason));
    std::free(ev);
    MC_CAPI_EXIT_VOID("mc_event_free");
}

void mc_remove_event(mc_cache_t cache, int listener_id) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_remove_event", "null-handle");
    auto bucket = listenersFor(cast(cache), /*create=*/false);
    if (!bucket) return;
    std::function<void()> unsub;
    {
        std::lock_guard<std::mutex> lk(bucket->mutex);
        auto it = bucket->unsubscribers.find(listener_id);
        if (it == bucket->unsubscribers.end()) return;
        unsub = std::move(it->second);
        bucket->unsubscribers.erase(it);
    }
    if (unsub) unsub();  // detaches from the (still-alive) emitter
    MC_CAPI_EXIT_VOID("mc_remove_event");
}

void mc_set_progress_cadence(mc_cache_t cache, int kind, const char* cacheKey,
                             int interval_ms, int64_t min_bytes) {
    MC_CAPI_ENTER();
    auto* mc = cast(cache);
    if (!mc || !cacheKey) return;
    const auto k = (kind == 1) ? MediaCache::ProgressKind::Cache
                               : MediaCache::ProgressKind::Download;
    mc->setProgressCadence(k, std::string(cacheKey), interval_ms, min_bytes);
    MC_CAPI_EXIT_VOID("mc_set_progress_cadence");
}

void mc_clear_progress_cadence(mc_cache_t cache, int kind, const char* cacheKey) {
    MC_CAPI_ENTER();
    auto* mc = cast(cache);
    if (!mc || !cacheKey) return;
    const auto k = (kind == 1) ? MediaCache::ProgressKind::Cache
                               : MediaCache::ProgressKind::Download;
    mc->clearProgressCadence(k, std::string(cacheKey));
    MC_CAPI_EXIT_VOID("mc_clear_progress_cadence");
}

// --- Connectivity ---

void* mc_create_connectivity_observer(void) {
    MC_CAPI_ENTER();
    return static_cast<void*>(new ConnectivityObserver());
    MC_CAPI_EXIT("mc_create_connectivity_observer", nullptr);
}

void mc_destroy_connectivity_observer(void* observer) {
    MC_CAPI_ENTER();
    delete static_cast<ConnectivityObserver*>(observer);
    MC_CAPI_EXIT_VOID("mc_destroy_connectivity_observer");
}

void mc_set_online(void* observer, int online) {
    MC_CAPI_ENTER();
    if (observer) {
        static_cast<ConnectivityObserver*>(observer)->setOnline(online != 0);
    }
    MC_CAPI_EXIT_VOID("mc_set_online");
}

// --- Tee buffer ---

size_t mc_compute_tee_capacity(int64_t total_size, double duration_ms) {
    MC_CAPI_ENTER();
    return computeTeeCapacity(total_size, duration_ms);
    MC_CAPI_EXIT("mc_compute_tee_capacity", 0);
}

void mc_resize_tee(mc_cache_t cache, const char* cacheKey, size_t capacity) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE_VOID(cache != nullptr, "mc_resize_tee", "null-handle");
    cast(cache)->teeBuffer().resize(cacheKey, capacity);
    MC_CAPI_EXIT_VOID("mc_resize_tee");
}

// --- Cache plugin factory registry ---
//
// The factory helpers (mc_create_cache_plugin_from_factory,
// mc_has_cache_plugin_factory, mc_destroy_cache_plugin_handle,
// mc_create_cache_plugin_from_factory_with_dict) are intentionally defined
// PER-PLATFORM rather than here, mirroring the custom-eviction-policy
// pattern (see MCNativeCache.mm for iOS and jni_bridge.cpp for Android).
//
// Why: the *_with_dict form needs to accept whatever native map type the
// host language uses (NSDictionary, JNI jobject, etc.) and flatten it into
// a ScalarConfig without a bridge crossing per hook. Keeping the
// conversion code next to the platform shim avoids a universal dependency
// on ObjC/JNI runtime headers inside the portable capi translation unit.

// --- Logging ---
//
// Nothing here is wrapped in the boundary guard: these are the functions a host
// calls to find out why something failed, so they must not be able to fail
// themselves. Each one does atomic or short-lock work and nothing that throws.

void mc_set_log_callback(mc_log_callback_t cb, void* user_data) {
    log::LogTarget::process().setSink(cb, user_data);
}

void mc_set_log_level(int level) { log::LogTarget::process().setLevel(level); }

int mc_get_log_level(void) { return log::LogTarget::process().effectiveLevel(); }

void mc_set_cache_log_callback(mc_cache_t cache, mc_log_callback_t cb, void* user_data) {
    auto* mc = cast(cache);
    if (!mc) return;
    mc->logTarget()->setSink(cb, user_data);
}

void mc_set_cache_log_level(mc_cache_t cache, int level) {
    auto* mc = cast(cache);
    if (!mc) return;
    mc->logTarget()->setLevel(level);
}

void mc_set_cache_log_callback_owned(mc_cache_t cache,
                                     mc_log_record_callback_t cb,
                                     void* user_data) {
    auto* mc = cast(cache);
    if (!mc) return;
    if (!cb) {
        mc->logTarget()->setSink(nullptr, nullptr);
        return;
    }
    OwnedLogSink* sink = nullptr;
    {
        std::lock_guard<std::mutex> lk(g_ownedLogMutex);
        auto owned = std::make_unique<OwnedLogSink>(OwnedLogSink{cb, user_data});
        sink = owned.get();
        g_ownedLogSinks[cache].push_back(std::move(owned));
    }
    mc->logTarget()->setSink(&ownedLogTrampoline, sink);
}

void mc_log_record_free(mc_log_record_t* record) {
    if (!record) return;
    std::free(const_cast<char*>(record->event));
    if (record->fields) {
        for (int i = 0; i < record->field_count; ++i) {
            std::free(const_cast<char*>(record->fields[i].key));
            std::free(const_cast<char*>(record->fields[i].s));
        }
        std::free(const_cast<mc_log_field_t*>(record->fields));
    }
    std::free(record);
}

int mc_log_level_from_string(const char* name) { return log::levelFromString(name); }

const char* mc_last_error(void) { return boundary::lastError(); }

const char* mc_last_error_code(void) { return boundary::lastErrorCode(); }

void mc_clear_last_error(void) { boundary::clearLastError(); }

int mc_is_known_strategy_type(const char* type) {
    if (!type || !*type) return 0;
    return isBuiltInStrategyType(type) || hasCacheStrategyFactory(type) ? 1 : 0;
}

int mc_get_strategy(mc_cache_t cache, char* buffer, size_t buffer_size) {
    MC_CAPI_ENTER();
    MC_CAPI_REQUIRE(cache != nullptr, "mc_get_strategy", "null-handle", 0);
    return vmsWriteStr(cast(cache)->strategy(), buffer, buffer_size);
    MC_CAPI_EXIT("mc_get_strategy", 0);
}
