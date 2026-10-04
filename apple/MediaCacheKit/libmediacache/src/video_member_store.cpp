#include <mediacache/video_member_store.h>
#include <cstdint>
#include <mediacache/cache_key.h>
#include <nlohmann/json.hpp>
#include <fstream>

namespace mediacache {

namespace {
/** Sidecar name for the persisted signed-URL map (web suffix `:signed-urls`). */
constexpr const char* kSignedUrlsSidecar = "signed-urls";
}  // namespace

// ── SidecarSignedUrlStore ───────────────────────────────────────────────────

VideoMemberStore::SidecarSignedUrlStore::SidecarSignedUrlStore(
    RangeStore& store, const std::string& parentKey)
    : store_(store), parentKey_(parentKey) {}

void VideoMemberStore::SidecarSignedUrlStore::hydrate() {
    if (hydrated_) return;
    if (parentKey_.empty()) return;  // transient until a parent key exists
    auto content = store_.readMetadata(parentKey_, kSignedUrlsSidecar);
    if (content) {
        auto j = nlohmann::json::parse(*content, nullptr, false);
        if (j.is_discarded()) {
            // Every member URL has to be re-signed from scratch, which is a
            // burst of resolver calls with no obvious cause.
            MC_WARN(log_, MC_LOG_EVENT_STORAGE_CORRUPT, log::str(MC_LOG_FIELD_CACHE_KEY, parentKey_),
                    log::reason("signed-url-sidecar"));
        }
        if (!j.is_discarded() && j.is_object()) {
            for (auto& [id, rec] : j.items()) {
                SignedUrlResult r;
                if (rec.contains("url") && rec["url"].is_string())
                    r.url = rec["url"].get<std::string>();
                if (rec.contains("expiresAt") && rec["expiresAt"].is_number_integer())
                    r.expiresAt = rec["expiresAt"].get<int64_t>();
                if (!r.url.empty()) map_[id] = r;
            }
        }
    }
    hydrated_ = true;
}

void VideoMemberStore::SidecarSignedUrlStore::persist() {
    if (parentKey_.empty()) return;  // can't persist without a parent key yet
    nlohmann::json j = nlohmann::json::object();
    for (const auto& [id, rec] : map_) {
        nlohmann::json r;
        r["url"] = rec.url;
        // Omit expiresAt when unknown, matching the web optional `expiresAt?`.
        if (rec.expiresAt > 0) r["expiresAt"] = rec.expiresAt;
        j[id] = r;
    }
    store_.writeMetadata(parentKey_, kSignedUrlsSidecar, j.dump(2));
}

std::optional<SignedUrlResult>
VideoMemberStore::SidecarSignedUrlStore::load(const std::string& id) {
    hydrate();
    auto it = map_.find(id);
    if (it == map_.end()) return std::nullopt;
    return it->second;
}

void VideoMemberStore::SidecarSignedUrlStore::save(const std::string& id,
                                                   const SignedUrlResult& record) {
    hydrate();
    map_[id] = record;
    persist();
}

void VideoMemberStore::SidecarSignedUrlStore::erase(const std::string& id) {
    hydrate();
    if (map_.erase(id)) persist();
}

// ── VideoMemberStore ────────────────────────────────────────────────────────

VideoMemberStore::VideoMemberStore(CompositeStore& composite, RangeStore& store,
                                   std::shared_ptr<PlatformHttp> http,
                                   VideoMemberStoreConfig config)
    : composite_(composite),
      store_(store),
      http_(std::move(http)),
      config_(std::move(config)),
      urlStore_(store_, parentKey_),
      urlSession_(config_.resolveSignedUrl, urlStore_),
      shouldReadCache_(config_.strategy != CacheStrategy::NetworkFirst &&
                       config_.strategy != CacheStrategy::NetworkOnly),
      shouldWriteCache_(config_.strategy != CacheStrategy::CacheOnly &&
                        config_.strategy != CacheStrategy::NetworkOnly) {}

void VideoMemberStore::note(const std::string& url, bool isManifest) {
    if (isManifest && masterManifestUrl_.empty()) masterManifestUrl_ = url;
    if (parentKey_.empty()) {
        // Explicit cacheKey wins as the composite parent identity; otherwise
        // derive it from the first URL (legacy behaviour). URLs are still used
        // for fetches and member ids either way.
        parentKey_ = config_.cacheKey.empty()
                         ? normalizeUrl(url, config_.includeQueryString)
                         : config_.cacheKey;
        // Load any range coverage persisted for this parent in a previous session
        // BEFORE asserting storage mode. Member presence is derived from the
        // RangeStore coverage, which a fresh RangeStore only populates lazily per
        // key (the parent key is not a CacheIndex entry, so nothing loads it
        // otherwise) - without this, members written before a restart read back as
        // missing. Safe no-op when no index file exists yet.
        store_.loadIndex(parentKey_);
        ensureParentStorageMode();
    }
}

void VideoMemberStore::ensureParentStorageMode() {
    if (storageModeSet_ || parentKey_.empty()) return;
    storageModeSet_ = true;
    if (config_.storageMode == VideoStorageMode::Segmented) {
        store_.setStorageMode(parentKey_, VideoStorageMode::Segmented,
                              config_.segmentSize);
    }
}

std::string VideoMemberStore::memberId(
    const std::string& url, const std::optional<MemberByteRange>& range) const {
    std::string base = (url == masterManifestUrl_) ? "manifest" : url;
    if (!range.has_value()) return base;
    const auto& r = *range;
    return base + "#" + std::to_string(r.fromBytes) + "-" +
           (r.hasToBytes ? std::to_string(r.toBytes) : std::string());
}

int64_t VideoMemberStore::ttlFor(MemberKind kind) const {
    switch (kind) {
        case MemberKind::Manifest: return config_.manifestTtl;
        case MemberKind::Key: return config_.keyTtl;
        case MemberKind::Segment:
        default: return config_.segmentTtl;
    }
}

std::optional<std::vector<uint8_t>> VideoMemberStore::read(
    const std::string& url, const std::optional<MemberByteRange>& range) {
    if (!shouldReadCache_) return std::nullopt;
    return readRaw(url, range);
}

std::optional<std::vector<uint8_t>> VideoMemberStore::readRaw(
    const std::string& url, const std::optional<MemberByteRange>& range) {
    if (parentKey_.empty()) return std::nullopt;
    std::string id = memberId(url, range);
    if (!composite_.hasMember(parentKey_, id)) return std::nullopt;
    return composite_.readMember(parentKey_, id);
}

void VideoMemberStore::write(const std::string& url, const uint8_t* data,
                             size_t len, MemberKind kind,
                             const std::optional<MemberByteRange>& range) {
    if (!shouldWriteCache_ || parentKey_.empty()) return;
    composite_.writeMember(parentKey_, memberId(url, range), data, len,
                           ttlFor(kind));
    // First materialised member registers + stamps the parent CacheEntry with
    // the configured request defaults - the native mirror of web `onParent`.
    if (!parentRegistered_) {
        parentRegistered_ = true;
        if (onParentEstablished_) {
            onParentEstablished_(
                parentKey_,
                masterManifestUrl_.empty() ? url : masterManifestUrl_);
        }
    }
}

std::vector<uint8_t> VideoMemberStore::fetchThrough(
    const std::string& url, MemberKind kind, const MemberFetchOptions& opts) {
    if (shouldReadCache_) {
        auto cached = readRaw(url, opts.range);
        if (cached.has_value()) {
            // Per HLS/DASH segment during playback - a few per second at most,
            // but enough that it belongs at debug rather than info.
            MC_DEBUG(log_, MC_LOG_EVENT_VIDEO_SEGMENT_SERVED, log::str(MC_LOG_FIELD_URL, url),
                     log::i64(MC_LOG_FIELD_BYTES, static_cast<int64_t>(cached->size())),
                     log::reason("cache"));
            return *cached;
        }
        if (config_.strategy == CacheStrategy::CacheOnly) {
            throw MemberHttpError(0, "cache-only: \"" + url + "\" not cached");
        }
    }

    try {
        auto data = networkFetch(url, opts);
        write(url, data.data(), data.size(), kind, opts.range);
        return data;
    } catch (...) {
        if (config_.strategy == CacheStrategy::NetworkFirst) {
            auto fallback = readRaw(url, opts.range);
            if (fallback.has_value()) {
                // Playback continues from cached bytes and the network failure
                // disappears - which is the point, but it also means nobody
                // notices the origin has been down for an hour.
                MC_WARN(log_, MC_LOG_EVENT_CACHE_STALE_SERVED,
                        log::str(MC_LOG_FIELD_CACHE_KEY, parentKey_),
                        log::str(MC_LOG_FIELD_URL, url), log::i64(MC_LOG_FIELD_AGE_MS, 0),
                        log::i64(MC_LOG_FIELD_BYTES, static_cast<int64_t>(fallback->size())),
                        log::reason("network-first-fallback"));
                return *fallback;
            }
        }
        throw;
    }
}

std::vector<uint8_t> VideoMemberStore::networkFetch(
    const std::string& url, const MemberFetchOptions& opts) {
    try {
        return fetchOnce(url, opts, /*forceRefresh=*/false);
    } catch (const MemberHttpError& err) {
        // A 401/403 on a signed request usually means the signature expired
        // mid-playback: re-resolve once and retry - mirrors the web
        // VideoMemberStore.networkFetch (retries once when a resolver exists).
        if (urlSession_.active() && (err.status == 401 || err.status == 403)) {
            MC_WARN(log_, MC_LOG_EVENT_SIGNED_URL_EXPIRED, log::str(MC_LOG_FIELD_URL, url),
                    log::i64(MC_LOG_FIELD_HTTP_STATUS, err.status),
                    log::reason("member-signature-rejected"));
            invalidateSignedUrl(url);
            return fetchOnce(url, opts, /*forceRefresh=*/true);
        }
        throw;
    }
}

std::vector<uint8_t> VideoMemberStore::fetchOnce(const std::string& url,
                                                 const MemberFetchOptions& opts,
                                                 bool forceRefresh) {
    // No HTTP client configured: a network fetch is impossible. Surface it as a
    // member error (status 0) so callers - and the C-API boundary - translate it
    // to a graceful miss instead of dereferencing a null pointer.
    if (!http_) {
        throw MemberHttpError(0, "no HTTP client configured for \"" + url + "\"");
    }

    // Member id / parent key stay the stable (unsigned) URL; only the network
    // fetch URL is signed, so cache identity survives re-signing.
    const std::string fetchUrl = signUrl(url, forceRefresh);

    HttpRequest req;
    req.url = fetchUrl;
    req.method = "GET";
    req.headers = config_.headers;
    req.applyTimeouts(config_.timeouts);
    for (const auto& [k, v] : opts.headers) req.headers[k] = v;
    if (opts.range.has_value()) {
        const auto& r = *opts.range;
        // HTTP Range is inclusive on both ends; our range toBytes is exclusive.
        std::string val = "bytes=" + std::to_string(r.fromBytes) + "-";
        if (r.hasToBytes) val += std::to_string(r.toBytes - 1);
        req.headers["Range"] = val;
    }

    HttpResponse resp = http_->execute(req);
    if (resp.statusCode >= 200 && resp.statusCode < 300) return resp.body;
    if (resp.statusCode == 401 || resp.statusCode == 403) {
        throw MemberHttpError(resp.statusCode, "auth failure for \"" + url + "\"");
    }
    throw MemberHttpError(resp.statusCode,
                          "failed to fetch \"" + url + "\" - HTTP " +
                              std::to_string(resp.statusCode));
}

std::string VideoMemberStore::signUrl(const std::string& url, bool forceRefresh) {
    if (!urlSession_.active()) return url;
    ResolvedSignedUrl r = urlSession_.resolve(url, forceRefresh);
    return r.url.empty() ? url : r.url;
}

void VideoMemberStore::invalidateSignedUrl(const std::string& url) {
    urlStore_.erase(url);
}

}  // namespace mediacache
