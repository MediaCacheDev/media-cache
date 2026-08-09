#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/signed_url_session.h>
#include <mediacache/signed_url.h>
#include <chrono>
#include <unordered_map>
#include <string>

using namespace mediacache;

namespace {

int64_t nowMs() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

// Simple in-memory backing store. Returns whatever was saved (no extra reuse
// strictness) so it exercises the session's own expiry logic — mirrors the
// VideoMemberStore `:signed-urls` sidecar semantics (reuse unknown expiries).
class MemStore : public SignedUrlStore {
public:
    std::unordered_map<std::string, SignedUrlResult> map;
    int saves = 0;
    int erases = 0;

    std::optional<SignedUrlResult> load(const std::string& id) override {
        auto it = map.find(id);
        if (it == map.end()) return std::nullopt;
        return it->second;
    }
    void save(const std::string& id, const SignedUrlResult& rec) override {
        map[id] = rec;
        ++saves;
    }
    void erase(const std::string& id) override {
        if (map.erase(id)) ++erases;
    }
};

}  // namespace

TEST(SignedUrlSession, NoResolverIsPassthroughEmpty) {
    MemStore store;
    SignedUrlSession session(nullptr, store);
    EXPECT_FALSE(session.active());

    auto r = session.resolve("https://x/a.ts");
    EXPECT_TRUE(r.url.empty());  // caller falls back to its own URL
    EXPECT_FALSE(r.wasReused);
    EXPECT_EQ(store.saves, 0);
}

TEST(SignedUrlSession, FreshResolvePersistsAndReports) {
    MemStore store;
    int calls = 0;
    SignedUrlSession session(
        [&](const std::string& id) {
            ++calls;
            return SignedUrlResult{id + "?sig=1", nowMs() + 600'000};
        },
        store);

    auto r = session.resolve("vid");
    EXPECT_EQ(r.url, "vid?sig=1");
    EXPECT_FALSE(r.wasReused);
    EXPECT_EQ(calls, 1);
    EXPECT_EQ(store.saves, 1);
    ASSERT_TRUE(store.map.count("vid"));
}

TEST(SignedUrlSession, ReusesNonExpiredWithoutCallingResolver) {
    MemStore store;
    int calls = 0;
    SignedUrlSession session(
        [&](const std::string& id) {
            ++calls;
            return SignedUrlResult{id + "?sig=" + std::to_string(calls),
                                   nowMs() + 600'000};
        },
        store);

    auto first = session.resolve("vid");
    auto second = session.resolve("vid");

    EXPECT_EQ(calls, 1);  // resolver hit once
    EXPECT_FALSE(first.wasReused);
    EXPECT_TRUE(second.wasReused);
    EXPECT_EQ(second.url, first.url);
}

TEST(SignedUrlSession, ReResolvesWhenExpired) {
    MemStore store;
    int calls = 0;
    // First mint is already expired (past), forcing a re-resolve next call.
    SignedUrlSession session(
        [&](const std::string& id) {
            ++calls;
            int64_t exp = calls == 1 ? nowMs() - 1000 : nowMs() + 600'000;
            return SignedUrlResult{id + "?sig=" + std::to_string(calls), exp};
        },
        store);

    auto first = session.resolve("vid");
    auto second = session.resolve("vid");

    EXPECT_EQ(calls, 2);
    EXPECT_FALSE(second.wasReused);
    EXPECT_NE(second.url, first.url);
}

TEST(SignedUrlSession, ForceRefreshBypassesReuse) {
    MemStore store;
    int calls = 0;
    SignedUrlSession session(
        [&](const std::string& id) {
            ++calls;
            return SignedUrlResult{id + "?sig=" + std::to_string(calls),
                                   nowMs() + 600'000};
        },
        store);

    session.resolve("vid");
    auto forced = session.resolve("vid", /*forceRefresh=*/true);

    EXPECT_EQ(calls, 2);
    EXPECT_FALSE(forced.wasReused);
    EXPECT_EQ(forced.url, "vid?sig=2");
}

TEST(SignedUrlSession, ResolverReturningEmptyYieldsEmptyAndNoPersist) {
    MemStore store;
    SignedUrlSession session(
        [&](const std::string&) { return SignedUrlResult{"", 0}; }, store);

    auto r = session.resolve("vid");
    EXPECT_TRUE(r.url.empty());
    EXPECT_FALSE(r.wasReused);
    EXPECT_EQ(store.saves, 0);
}

TEST(SignedUrlSession, UnknownExpiryIsReused) {
    MemStore store;
    int calls = 0;
    // No parseable expiry in the URL and expiresAt = 0 → "unknown". Matches the
    // web VideoMemberStore: reuse unknown-expiry signatures (rely on a later
    // 401/403 to refresh), since isSignedUrlExpired(0) == false.
    SignedUrlSession session(
        [&](const std::string& id) {
            ++calls;
            return SignedUrlResult{id + "?t=" + std::to_string(calls), 0};
        },
        store);

    session.resolve("vid");
    auto second = session.resolve("vid");
    EXPECT_EQ(calls, 1);
    EXPECT_TRUE(second.wasReused);
}

TEST(SignedUrlSession, NormalisesExpiryFromUrl) {
    MemStore store;
    // Resolver gives expiresAt=0 but the URL carries a Cloudflare `exp` param in
    // the far future → normalizeSignedUrlResult should parse it and persist it.
    int64_t expSec = (nowMs() + 3'600'000) / 1000;
    SignedUrlSession session(
        [&](const std::string& id) {
            return SignedUrlResult{id + "?exp=" + std::to_string(expSec), 0};
        },
        store);

    session.resolve("vid");
    ASSERT_TRUE(store.map.count("vid"));
    EXPECT_GT(store.map["vid"].expiresAt, 0);
}

TEST(SignedUrlSession, ShouldFreeReResolveOnlyForReusedAuthFailure) {
    MemStore store;
    SignedUrlSession session([&](const std::string& id) {
        return SignedUrlResult{id + "?sig", nowMs() + 600'000};
    }, store);

    ResolvedSignedUrl reused{"u", 1, /*wasReused=*/true};
    ResolvedSignedUrl fresh{"u", 1, /*wasReused=*/false};

    EXPECT_TRUE(session.shouldFreeReResolve(reused, /*authFailure=*/true));
    EXPECT_FALSE(session.shouldFreeReResolve(reused, /*authFailure=*/false));
    EXPECT_FALSE(session.shouldFreeReResolve(fresh, /*authFailure=*/true));

    // Inactive session never re-resolves.
    SignedUrlSession inactive(nullptr, store);
    EXPECT_FALSE(inactive.shouldFreeReResolve(reused, true));
}

TEST(SignedUrlSession, CallbackStoreStrictnessGatesReuse) {
    // A store that only returns records with a KNOWN expiry (>0) — the leader's
    // strictness. An unknown-expiry record is therefore NOT reused.
    std::unordered_map<std::string, SignedUrlResult> backing;
    CallbackSignedUrlStore store(
        [&](const std::string& id) -> std::optional<SignedUrlResult> {
            auto it = backing.find(id);
            if (it != backing.end() && it->second.expiresAt > 0) return it->second;
            return std::nullopt;
        },
        [&](const std::string& id, const SignedUrlResult& r) { backing[id] = r; });

    int calls = 0;
    SignedUrlSession session(
        [&](const std::string& id) {
            ++calls;
            return SignedUrlResult{id + "?t", 0};  // unknown expiry
        },
        store);

    session.resolve("vid");
    auto second = session.resolve("vid");
    // Stored, but load() rejects it (expiry not > 0) → resolver hit again.
    EXPECT_EQ(calls, 2);
    EXPECT_FALSE(second.wasReused);
}
