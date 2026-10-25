#include <mediacache/signed_url_session.h>
#include <cstdint>
#include <mediacache/extension.h>
#include <mediacache/signed_url.h>

#include <chrono>

namespace mediacache {

ResolvedSignedUrl SignedUrlSession::resolve(const std::string& id,
                                            bool forceRefresh) {
    ResolvedSignedUrl out;  // url = "" → caller falls back to its own URL.
    if (!resolver_) return out;

    if (!forceRefresh) {
        auto cached = store_.load(id);
        if (cached.has_value() && !cached->url.empty()
            && !isSignedUrlExpired(cached->expiresAt)) {
            out.url = cached->url;
            out.expiresAt = cached->expiresAt;
            out.wasReused = true;
            MC_DEBUG(log_, MC_LOG_EVENT_SIGNED_URL_RESOLVED, log::str(MC_LOG_FIELD_CACHE_KEY, id),
                     log::i64(MC_LOG_FIELD_DURATION_MS, 0), log::reason("reused"));
            return out;
        }
    }

    // The resolver is app code doing a network round-trip on the request's
    // critical path, so its cost belongs in the record - a slow one shows up
    // to the user as a slow cache.
    const auto startedAt = std::chrono::steady_clock::now();
    auto elapsedSince = [startedAt] {
        return static_cast<int64_t>(std::chrono::duration_cast<std::chrono::milliseconds>(
                                        std::chrono::steady_clock::now() - startedAt)
                                        .count());
    };
    SignedUrlResult resolved;
    try {
        resolved = normalizeSignedUrlResult(resolver_(id));
    } catch (const ExtensionError& e) {
        MC_WARN(log_, MC_LOG_EVENT_SIGNED_URL_RESOLVE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, id),
                log::i64(MC_LOG_FIELD_DURATION_MS, elapsedSince()),
                log::str(MC_LOG_FIELD_ERROR_CODE, e.code()), log::err(e));
        throw;
    } catch (const std::exception& e) {
        MC_WARN(log_, MC_LOG_EVENT_SIGNED_URL_RESOLVE_FAILED, log::str(MC_LOG_FIELD_CACHE_KEY, id),
                log::i64(MC_LOG_FIELD_DURATION_MS, elapsedSince()), log::err(e));
        throw;
    }
    const int64_t elapsedMs = elapsedSince();

    if (resolved.url.empty()) {
        // The caller quietly falls back to the unsigned URL, which will
        // usually 403 several layers away from the resolver that returned
        // nothing.
        MC_WARN(log_, MC_LOG_EVENT_SIGNED_URL_RESOLVE_FAILED,
                log::str(MC_LOG_FIELD_CACHE_KEY, id),
                log::i64(MC_LOG_FIELD_DURATION_MS, elapsedMs),
                log::reason("resolver-returned-empty"));
        return out;
    }

    // A URL that is already expired when it is minted means the resolver and
    // this device disagree about the time, and every request will re-resolve.
    if (resolved.expiresAt > 0 && isSignedUrlExpired(resolved.expiresAt)) {
        MC_WARN(log_, MC_LOG_EVENT_SIGNED_URL_EXPIRED, log::str(MC_LOG_FIELD_CACHE_KEY, id),
                log::reason("expired-on-arrival"));
    }

    store_.save(id, resolved);
    out.url = resolved.url;
    out.expiresAt = resolved.expiresAt;
    out.wasReused = false;
    MC_DEBUG(log_, MC_LOG_EVENT_SIGNED_URL_RESOLVED, log::str(MC_LOG_FIELD_CACHE_KEY, id),
             log::i64(MC_LOG_FIELD_DURATION_MS, elapsedMs),
             log::reason("resolved"));
    return out;
}

}  // namespace mediacache
