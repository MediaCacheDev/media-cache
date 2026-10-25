#pragma once
#include "composite_store.h"
#include <cstdint>
#include "logging.h"
#include "range_store.h"
#include "signed_url_session.h"
#include "platform_http.h"
#include "strategy_engine.h"  // CacheStrategy, SignedUrlResolver
#include <functional>
#include <memory>
#include <optional>
#include <stdexcept>
#include <string>
#include <unordered_map>
#include <vector>

namespace mediacache {

/**
 * Per-video member store - the native mirror of the web `VideoMemberStore`
 * (`packages/media-cache/src/video/video-member-store.ts`). One per video: it
 * captures the parent key from the first manifest/segment request and serves /
 * writes every other request as a **member** under that single composite entry
 * (design §3b, §4n), so a section warmed by `get({range})` and a section played
 * by the player share storage and replay offline.
 *
 * Built on the Phase-2 primitives: {@link CompositeStore} (member bytes) +
 * {@link SignedUrlSession} (resolve-once / reuse-until-expiry / one re-resolve
 * on a stale-signature 401/403), with resolved signatures persisted to a
 * `:signed-urls` sidecar (same shape/suffix as web) so they survive a restart.
 *
 * Member-id scheme (identical to web, must match the warm path):
 * - the **master** manifest → `"manifest"`;
 * - everything else → its raw request URL, with a `#fromBytes-toBytes` suffix for
 *   `EXT-X-BYTERANGE` / SegmentBase sub-ranges (open-ended → `#fromBytes-`).
 */

/** What a cached request is - drives per-class TTL. */
enum class MemberKind { Manifest, Segment, Key };

/** A byte sub-range of a backing file. `toBytes` exclusive; open-ended when absent. */
struct MemberByteRange {
    int64_t fromBytes = 0;
    int64_t toBytes = 0;
    bool hasToBytes = false;
};

/** Per-request fetch knobs for {@link VideoMemberStore::fetchThrough}. */
struct MemberFetchOptions {
    std::unordered_map<std::string, std::string> headers;
    std::optional<MemberByteRange> range;
};

/** An HTTP failure surfaced by a member fetch (carries the status code). */
class MemberHttpError : public std::runtime_error {
public:
    int status;
    MemberHttpError(int s, const std::string& msg)
        : std::runtime_error(msg), status(s) {}
};

struct VideoMemberStoreConfig {
    /** Strategy type, persisted on the parent entry. Empty = the cache-level strategy. */
    std::string strategy;
    /**
     * What the strategy does to members. `MediaCache::createVideoMemberStore`
     * resolves it through the cache's strategies; unset, it is the built-in
     * behaviour for `strategy` (cache-first for a custom type).
     */
    std::optional<StreamingBehaviour> streaming;
    /** Effective resolver (per-item over cache-level - resolved by the caller). */
    SignedUrlResolver resolveSignedUrl;
    /** Per-class TTLs in seconds; -1 = unset. */
    int64_t manifestTtl = -1;
    int64_t segmentTtl = -1;
    int64_t keyTtl = -1;
    /** Extra headers sent with every member fetch. */
    std::unordered_map<std::string, std::string> headers;
    bool includeQueryString = true;
    /**
     * Explicit composite parent identity (the "cache key"). When non-empty it
     * becomes the store's parent key verbatim, so distinct manifest/segment
     * URLs can be grouped under one video entry while the URLs are still used
     * for fetches and member ids. Empty (default) → derive the parent key from
     * the first URL via `normalizeUrl(url, includeQueryString)` (legacy
     * behaviour). Mirrors `GetOptions::cacheKey` for progressive `get()`.
     */
    std::string cacheKey;
    /** Physical storage shape for the video's bytes (set on the parent key). */
    VideoStorageMode storageMode = VideoStorageMode::Sparse;
    int64_t segmentSize = 0;
    /**
     * Per-video override of what eviction reclaims. `std::nullopt` (default)
     * inherits `MediaCacheConfig::videoEvictionMode`. Unlike progressive video
     * there is no companion storage knob: adaptive members are already separate
     * objects at manifest-defined sizes, so an adaptive parent is always stored
     * chunked and `Chunk` eviction is always available to it.
     */
    std::optional<VideoShape> videoEvictionMode;
    /** Manifest format ("hls" | "dash" | ""), informational. */
    std::string format;

    // ── Parent-entry request defaults ──────────────────────────────────
    // Mirror the web composite/CacheRequestOptions surface: applied to the
    // single parent CacheEntry when the first member is materialised, so the
    // video obeys the same TTL / tag / pin / priority / retry / credentials
    // rules as a get()/stream() entry. Inheritance is the same 3-tier model
    // (per-call > entry > cache config) resolved by the strategy engine.
    /** Parent-entry TTL in seconds; kTtlUnset (-1) = inherit cache default. */
    int64_t ttl = -1;
    /** Tags stamped on the parent entry (empty = unset). */
    std::vector<std::string> tags;
    /** Pin the parent entry - survives eviction sweeps (offline downloads). */
    bool pinned = false;
    /** Download priority for the parent entry; honoured only when `prioritySet`. */
    DownloadPriority priority = DownloadPriority::Normal;
    bool prioritySet = false;
    /** Per-video retry override (nullopt = inherit cache policy). */
    std::optional<RetryPolicy> retry;
    /** Transport timeouts for member fetches; unset fields inherit the cache config. */
    TransportTimeouts timeouts;
    /** Credentials mode ("include" | "omit" | "same-origin"); empty = unset. */
    std::string credentials;
    /** Tristate ignore-server-headers: -1 unset, 0 false, 1 true. */
    int ignoreServerHeadersTri = -1;
    /** Content version stamp stamped on the parent entry (web `version`);
     *  empty = unset. */
    std::string version;
};

class VideoMemberStore {
public:

    /**
     * Receives the owning cache's logger, so this subsystem's records carry the
     * cache's identity and obey its level. Silent until then, which is what a
     * standalone use of it (and most of the test suite) wants.
     */
    void setLog(log::Logger log) {
        log_ = std::move(log);
        urlStore_.setLog(log_);
        urlSession_.withLog(log_);
    }
    VideoMemberStore(CompositeStore& composite, RangeStore& store,
                     std::shared_ptr<PlatformHttp> http,
                     VideoMemberStoreConfig config);

    /** Whether reads consult the cache (false for network-first / -only). */
    bool shouldReadCache() const { return flags_.readCache; }
    /** Whether writes persist (false for cache-only / network-only). */
    bool shouldWriteCache() const { return flags_.writeCache; }

    const std::string& parentCacheKey() const { return parentCacheKey_; }

    /**
     * Note a request so the parent key can be established. The first manifest
     * seen becomes the master (its bytes map to `"manifest"`); the parent key is
     * `config.cacheKey` when set, otherwise derived from the first request of
     * any kind via `normalizeUrl`. Sets the parent's storage mode on first call.
     */
    void note(const std::string& url, bool isManifest);

    /** Member id for a request URL (+ optional byte range). Master → `"manifest"`. */
    std::string memberId(const std::string& url,
                         const std::optional<MemberByteRange>& range = std::nullopt) const;

    /** Cache read honouring strategy (nullopt for network-first/only). */
    std::optional<std::vector<uint8_t>> read(
        const std::string& url,
        const std::optional<MemberByteRange>& range = std::nullopt);

    /** Cache read ignoring strategy gating (network-first fallback). */
    std::optional<std::vector<uint8_t>> readRaw(
        const std::string& url,
        const std::optional<MemberByteRange>& range = std::nullopt);

    /** Persist a member (no-op for cache-only). */
    void write(const std::string& url, const uint8_t* data, size_t len,
               MemberKind kind,
               const std::optional<MemberByteRange>& range = std::nullopt);

    /**
     * Read-or-fetch a member. Honours strategy: cache-first serves a present
     * member; cache-only throws on a miss; network-first/only fetch first
     * (network-first falls back to cache on a network error). Fetched bytes are
     * written back as a member. Re-signs + retries once on a 401/403.
     */
    std::vector<uint8_t> fetchThrough(const std::string& url, MemberKind kind,
                                      const MemberFetchOptions& opts = {});

    /**
     * Mint the network fetch URL via the resolver (reuse-until-expiry).
     * `forceRefresh` re-resolves after an auth failure. Returns `url` unchanged
     * when no resolver is configured. Exposed so player-driven adapters
     * (dash/shaka equivalents) can sign an outgoing URL on a cache miss.
     */
    std::string signUrl(const std::string& url, bool forceRefresh = false);

    /** Drop any cached signed URL for `url` so the next sign re-resolves. */
    void invalidateSignedUrl(const std::string& url);

    /**
     * Callback fired once, when the first member is materialised under the
     * parent key - the native mirror of the web composite `onParent` hook. Set
     * by {@link MediaCache::createVideoMemberStore} to upsert + apply the
     * parent CacheEntry's request defaults (TTL/tags/pin/priority/retry/…).
     * Args: `(parentCacheKey, masterUrl)`.
     */
    void setOnParentEstablished(
        std::function<void(const std::string&, const std::string&)> cb) {
        onParentEstablished_ = std::move(cb);
    }

private:

    log::Logger log_;
    // Sidecar-backed signed-URL store: a lazily-hydrated in-memory map written
    // through to `${parentCacheKey}:signed-urls` (via RangeStore::metadataPath), with
    // the same JSON shape as the web sidecar. Transient (memory-only) until a
    // parent key is known.
    class SidecarSignedUrlStore : public SignedUrlStore {
    public:
        SidecarSignedUrlStore(RangeStore& store, const std::string& parentCacheKey);
        std::optional<SignedUrlResult> load(const std::string& id) override;
        void save(const std::string& id, const SignedUrlResult& record) override;
        void erase(const std::string& id) override;
        void setLog(const log::Logger& log) { log_ = log; }

    private:
        log::Logger log_;
        RangeStore& store_;
        const std::string& parentCacheKey_;
        std::unordered_map<std::string, SignedUrlResult> map_;
        bool hydrated_ = false;
        void hydrate();
        void persist();
    };

    int64_t ttlFor(MemberKind kind) const;
    std::vector<uint8_t> networkFetch(const std::string& url,
                                      const MemberFetchOptions& opts);
    std::vector<uint8_t> fetchOnce(const std::string& url,
                                   const MemberFetchOptions& opts,
                                   bool forceRefresh);
    void ensureParentStorageMode();

    CompositeStore& composite_;
    RangeStore& store_;
    std::shared_ptr<PlatformHttp> http_;
    VideoMemberStoreConfig config_;

    std::string masterManifestUrl_;
    std::string parentCacheKey_;
    bool storageModeSet_ = false;
    bool parentRegistered_ = false;
    std::function<void(const std::string&, const std::string&)>
        onParentEstablished_;

    SidecarSignedUrlStore urlStore_;
    SignedUrlSession urlSession_;

    StreamingFlags flags_;
};

}  // namespace mediacache
