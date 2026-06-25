#include <mediacache/signed_url_session.h>
#include <mediacache/signed_url.h>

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
            return out;
        }
    }

    SignedUrlResult resolved = normalizeSignedUrlResult(resolver_(id));
    if (resolved.url.empty()) return out;  // resolver failed → caller fallback.

    store_.save(id, resolved);
    out.url = resolved.url;
    out.expiresAt = resolved.expiresAt;
    out.wasReused = false;
    return out;
}

}  // namespace mediacache
