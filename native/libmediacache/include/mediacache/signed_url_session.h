#pragma once
#include "logging.h"
#include <cstdint>
#include "strategy_engine.h"  // SignedUrlResult, SignedUrlResolver
#include <functional>
#include <optional>
#include <string>

namespace mediacache {

/**
 * The shared signed-URL lifecycle behind the `get()` leader and the
 * `VideoMemberStore`: **resolve-once / reuse-until-expiry / re-resolve-once on a
 * stale-signature auth failure**. Mirrors the web `signUrl()` helper and the
 * leader's inline signed-URL block, so all three surfaces (`get`, `stream`,
 * members) — and both stacks (JS / C++) — share one tested implementation and
 * can't drift.
 *
 * Storage-agnostic: *where* resolved signatures live is the {@link SignedUrlStore}'s
 * concern. The leader keys records by cache key (on the `CacheIndex` entry);
 * `VideoMemberStore` keys by member URL (in a `:signed-urls` sidecar). The
 * *reuse strictness* (e.g. "only reuse when a known expiry is recorded") also
 * lives in the store's `load()` so each caller keeps its exact policy.
 */

/** Outcome of resolving a fetch URL for an id. */
struct ResolvedSignedUrl {
    /** The URL to fetch. **Empty** = no signed URL available (no resolver, or
     *  the resolver returned nothing) — the caller falls back to its own URL. */
    std::string url;
    int64_t expiresAt = 0;   ///< epoch ms; 0 = unknown.
    bool wasReused = false;  ///< true = a stored non-expired signature was reused.
};

/** Pluggable persistence for resolved signed URLs. */
struct SignedUrlStore {
    virtual ~SignedUrlStore() = default;
    /** Return a reuse-eligible record for `id`, or nullopt. The caller's reuse
     *  strictness (e.g. require a known expiry) is enforced here. */
    virtual std::optional<SignedUrlResult> load(const std::string& id) = 0;
    /** Persist a freshly-resolved signature for `id`. */
    virtual void save(const std::string& id, const SignedUrlResult& record) = 0;
    /** Drop any stored signature for `id` (used on an auth failure). */
    virtual void erase(const std::string& id) = 0;
};

/** Lambda-backed {@link SignedUrlStore} for call sites that don't need a class. */
class CallbackSignedUrlStore : public SignedUrlStore {
public:
    using LoadFn = std::function<std::optional<SignedUrlResult>(const std::string&)>;
    using SaveFn = std::function<void(const std::string&, const SignedUrlResult&)>;
    using EraseFn = std::function<void(const std::string&)>;

    CallbackSignedUrlStore(LoadFn load, SaveFn save, EraseFn erase = nullptr)
        : load_(std::move(load)), save_(std::move(save)), erase_(std::move(erase)) {}

    std::optional<SignedUrlResult> load(const std::string& id) override {
        return load_ ? load_(id) : std::nullopt;
    }
    void save(const std::string& id, const SignedUrlResult& record) override {
        if (save_) save_(id, record);
    }
    void erase(const std::string& id) override {
        if (erase_) erase_(id);
    }

private:
    LoadFn load_;
    SaveFn save_;
    EraseFn erase_;
};

class SignedUrlSession {
public:
    SignedUrlSession(SignedUrlResolver resolver, SignedUrlStore& store)
        : resolver_(std::move(resolver)), store_(store) {}

    /** Sessions are short-lived and built per request, so they are handed the
     *  caller's logger rather than owning one. */
    SignedUrlSession& withLog(const log::Logger& log) {
        log_ = log;
        return *this;
    }

    /** True when a resolver is configured (otherwise `resolve` is a no-op). */
    bool active() const { return static_cast<bool>(resolver_); }

    /**
     * Resolve a fetch URL for `id`. With no resolver, returns an empty url
     * (caller falls back to its own). Otherwise reuses a stored non-expired
     * signature (`wasReused = true`), else mints a fresh one (normalised for
     * expiry) and persists it. `forceRefresh` skips the reuse check (used after
     * an auth failure). A resolver that returns nothing yields an empty url too.
     */
    ResolvedSignedUrl resolve(const std::string& id, bool forceRefresh = false);

    /**
     * Whether a failed fetch earns the single **free** re-resolve: only when a
     * resolver is active and the URL used was **reused** (a possibly-stale cached
     * signature). `authFailure` is the caller's status verdict — the `get()`
     * leader treats `403` as auth; `VideoMemberStore` treats `401`/`403` — kept
     * at the call site because the two surfaces legitimately differ. A
     * fresh-URL failure is real and governed by the retry policy, never here.
     */
    bool shouldFreeReResolve(const ResolvedSignedUrl& used, bool authFailure) const {
        return active() && used.wasReused && authFailure;
    }

private:
    SignedUrlResolver resolver_;
    SignedUrlStore& store_;
    log::Logger log_;
};

}  // namespace mediacache
