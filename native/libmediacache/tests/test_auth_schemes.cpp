// Authenticated origins, and what a cache does to them.
//
// Auth is unforgiving of a cache that is *nearly* right. A request that loses
// its credentials on the way out does not fail loudly — it comes back 401 and
// reads like an origin problem. A cache that files two users' bytes under one
// key does not fail at all; it just serves one of them the other's data. So
// these tests are less about the schemes themselves (a header is a header) and
// more about the seams: which requests carry the credentials, what is replayed
// from disk, what is shared between callers, and where the core stops helping.
//
// The schemes covered are the ones a real backend actually uses: HTTP Basic,
// Bearer/JWT, an API-key header, a session cookie obtained from a form login,
// and signed URLs. Client certificates (mTLS) and SPNEGO/Kerberos are
// deliberately absent — both are properties of the TLS/transport layer that the
// core never sees, and neither can be expressed through `GetOptions`.

#include <gtest/gtest.h>
#include <cstdint>
#include <mediacache/cache_index.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>

#include <atomic>
#include <chrono>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

/// The body every authenticated fixture serves once the caller gets in.
const std::vector<uint8_t> kPayload = {10, 20, 30, 40, 50, 60, 70, 80};

/// `user:pass` in base64 — spelled out rather than computed, because a test
/// that encodes its own expectation can agree with itself while disagreeing
/// with every real client.
constexpr const char* kBasicCredentials = "Basic dXNlcjpwYXNz";

/// Shaped like a real one (three dot-separated segments) so nothing downstream
/// can be accidentally relying on the token being a simple word.
constexpr const char* kJwt =
    "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhbGljZSIsImV4cCI6MjUyNDYwODAwMH0.c2ln";

HttpResponse ok(const std::vector<uint8_t>& body) {
    HttpResponse resp;
    resp.statusCode = 200;
    resp.body = body;
    resp.headers["content-length"] = std::to_string(body.size());
    return resp;
}

HttpResponse challenge(int status, const std::string& scheme) {
    HttpResponse resp;
    resp.statusCode = status;
    resp.error = status == 401 ? "Unauthorized" : "Forbidden";
    resp.headers["WWW-Authenticate"] = scheme;
    return resp;
}

/// "I have no opinion" — the mock falls through to its canned/range handling.
HttpResponse passThrough() {
    HttpResponse resp;
    resp.statusCode = 0;
    return resp;
}

}  // namespace

class AuthTest : public ::testing::Test {
protected:
    fs::path tmpDir;
    std::shared_ptr<MockPlatformHttp> mockHttp;
    std::unique_ptr<MediaCache> cache;

    void SetUp() override {
        tmpDir = fs::temp_directory_path() /
                 ("mc_auth_test_" +
                  std::to_string(std::hash<std::thread::id>{}(std::this_thread::get_id())) + "_" +
                  std::to_string(::testing::UnitTest::GetInstance()->random_seed()) + "_" +
                  std::to_string(reinterpret_cast<uintptr_t>(this)));
        fs::create_directories(tmpDir);

        mockHttp = std::make_shared<MockPlatformHttp>();

        MediaCacheConfig config;
        config.basePath = tmpDir.string();
        config.maxSizeBytes = 10 * 1024 * 1024;
        config.defaultStrategy = CacheStrategy::CacheFirst;
        config.maxConcurrentDownloads = 4;
        config.http = mockHttp;
        cache = std::make_unique<MediaCache>(config);
    }

    void TearDown() override {
        cache.reset();
        fs::remove_all(tmpDir);
    }

    /// An origin that serves `kPayload` only to a request carrying
    /// `name: value`, and answers the given challenge to everyone else.
    void requireHeader(const std::string& url, const std::string& name, const std::string& value,
                       int status = 401, const std::string& scheme = "Bearer") {
        mockHttp->setResponder(url, [name, value, status, scheme](const HttpRequest& req) {
            auto sent = findHeader(req.headers, name);
            if (!sent || *sent != value) return challenge(status, scheme);
            return ok(kPayload);
        });
    }

    /// Same gate, but the body comes from the mock's range machinery so the
    /// request is answered with real 206 slicing.
    void requireHeaderForRanges(const std::string& url, const std::string& name,
                                const std::string& value, std::vector<uint8_t> fullData) {
        mockHttp->setRangeResponse(url, std::move(fullData));
        mockHttp->setResponder(url, [name, value](const HttpRequest& req) {
            auto sent = findHeader(req.headers, name);
            if (!sent || *sent != value) return challenge(401, "Bearer");
            return passThrough();
        });
    }

    GetOptions withHeader(const std::string& name, const std::string& value) {
        GetOptions opts;
        opts.headers[name] = value;
        return opts;
    }

    /// Every header map the origin saw for `url`, in arrival order.
    std::vector<std::unordered_map<std::string, std::string>> seen(const std::string& url) {
        return mockHttp->getRequestHeaders(url);
    }
};

// ─── The schemes ──────────────────────────────────────────────────────────
//
// One test per scheme, each asserting the same two things from opposite sides:
// without the credential the fetch fails and nothing is cached, with it the
// bytes land. The "nothing is cached" half matters more than it looks — a 401
// body is a body, and a cache that stores it serves an error page as content.

TEST_F(AuthTest, BasicAuthCredentialsReachTheOrigin) {
    const std::string url = "https://origin.test/basic/report.pdf";
    requireHeader(url, "Authorization", kBasicCredentials, 401, "Basic realm=\"reports\"");

    GetResult denied = cache->get(url);
    EXPECT_TRUE(denied.uri.empty());
    EXPECT_FALSE(cache->has(url)) << "a 401 challenge body must not become the cached entry";

    GetResult allowed = cache->get(url, withHeader("Authorization", kBasicCredentials));
    EXPECT_FALSE(allowed.fromCache);
    EXPECT_EQ(allowed.sizeBytes, static_cast<int64_t>(kPayload.size()));
    EXPECT_TRUE(cache->has(url));
}

TEST_F(AuthTest, BearerTokenReachesTheOrigin) {
    const std::string url = "https://origin.test/bearer/clip.mp4";
    requireHeader(url, "Authorization", std::string("Bearer ") + kJwt);

    EXPECT_TRUE(cache->get(url).uri.empty());

    GetResult allowed = cache->get(url, withHeader("Authorization", std::string("Bearer ") + kJwt));
    EXPECT_EQ(allowed.sizeBytes, static_cast<int64_t>(kPayload.size()));
}

TEST_F(AuthTest, AnApiKeyHeaderReachesTheOrigin) {
    const std::string url = "https://origin.test/apikey/asset.bin";
    requireHeader(url, "X-Api-Key", "k-93bf1a", 403, "ApiKey");

    EXPECT_TRUE(cache->get(url).uri.empty());
    EXPECT_EQ(cache->get(url, withHeader("X-Api-Key", "k-93bf1a")).sizeBytes,
              static_cast<int64_t>(kPayload.size()));
}

// A session cookie is just a header to this core. Worth pinning, because the
// alternative reading — that there is a cookie jar in here somewhere — is the
// natural assumption for anyone arriving from a browser or from OkHttp.
TEST_F(AuthTest, ASessionCookieTravelsAsAnOrdinaryHeader) {
    const std::string url = "https://origin.test/session/private.jpg";
    requireHeader(url, "Cookie", "sid=8f14e45fceea167a");

    EXPECT_TRUE(cache->get(url).uri.empty());
    EXPECT_EQ(cache->get(url, withHeader("Cookie", "sid=8f14e45fceea167a")).sizeBytes,
              static_cast<int64_t>(kPayload.size()));
}

// The other half of having no jar: a `Set-Cookie` the origin hands back is not
// captured, so the *next* request does not carry it. A caller that logs in and
// expects the session to stick has to keep the cookie itself.
TEST_F(AuthTest, TheCoreDoesNotCaptureSetCookieFromAResponse) {
    const std::string loginUrl = "https://origin.test/login";
    const std::string assetUrl = "https://origin.test/session/after-login.jpg";

    HttpResponse loggedIn = ok({1});
    loggedIn.headers["Set-Cookie"] = "sid=granted-by-origin; Path=/; HttpOnly";
    mockHttp->setResponse(loginUrl, loggedIn);
    requireHeader(assetUrl, "Cookie", "sid=granted-by-origin");

    cache->get(loginUrl);
    GetResult afterLogin = cache->get(assetUrl);

    EXPECT_TRUE(afterLogin.uri.empty())
        << "no cookie jar: the Set-Cookie from /login is not replayed on the next request";

    auto headers = seen(assetUrl);
    ASSERT_EQ(headers.size(), 1u);
    EXPECT_EQ(headers[0].count("Cookie"), 0u);
}

// The form-login flow end to end, written the way an app actually has to do it:
// authenticate out of band, then hand the resulting cookie to the cache. Both
// assets ride the same session.
TEST_F(AuthTest, AFormLoginSessionCanBeCarriedAcrossSeveralGets) {
    const std::string loginUrl = "https://origin.test/login";
    const std::string first = "https://origin.test/session/one.bin";
    const std::string second = "https://origin.test/session/two.bin";

    mockHttp->setResponder(loginUrl, [](const HttpRequest& req) {
        // A form post the app makes itself; the cache is not involved.
        HttpResponse resp = ok({1});
        if (getHeader(req.headers, "content-type") == "application/x-www-form-urlencoded") {
            resp.headers["Set-Cookie"] = "sid=form-login-ok; Path=/";
        }
        return resp;
    });

    HttpRequest login;
    login.url = loginUrl;
    login.method = "POST";
    login.headers["content-type"] = "application/x-www-form-urlencoded";
    HttpResponse loginResp = mockHttp->execute(login);
    const std::string setCookie = getHeader(loginResp.headers, "set-cookie");
    const std::string cookie = setCookie.substr(0, setCookie.find(';'));
    ASSERT_EQ(cookie, "sid=form-login-ok");

    requireHeader(first, "Cookie", cookie);
    requireHeader(second, "Cookie", cookie);

    EXPECT_EQ(cache->get(first, withHeader("Cookie", cookie)).sizeBytes,
              static_cast<int64_t>(kPayload.size()));
    EXPECT_EQ(cache->get(second, withHeader("Cookie", cookie)).sizeBytes,
              static_cast<int64_t>(kPayload.size()));
}

// ─── Which requests carry the credentials ─────────────────────────────────
//
// This is the part worth testing. A header that reaches the first download and
// nothing else produces a cache that works until it needs to refresh.

TEST_F(AuthTest, RangeRequestsCarryTheCredentials) {
    const std::string url = "https://origin.test/bearer/movie.mp4";
    std::vector<uint8_t> full(4096);
    for (size_t i = 0; i < full.size(); ++i) full[i] = static_cast<uint8_t>(i & 0xFF);
    requireHeaderForRanges(url, "Authorization", "Bearer ranged", full);

    GetOptions opts = withHeader("Authorization", "Bearer ranged");
    opts.rangeStart = 1024;
    opts.rangeEnd = 2048;

    GetResult slice = cache->get(url, opts);
    EXPECT_EQ(slice.sizeBytes, 1024);

    auto headers = seen(url);
    ASSERT_GE(headers.size(), 1u);
    for (const auto& sent : headers) {
        EXPECT_EQ(getHeader(sent, "Authorization"), "Bearer ranged");
        EXPECT_FALSE(getHeader(sent, "Range").empty()) << "the gap fill must still be ranged";
    }
}

TEST_F(AuthTest, ARetriedRequestStillCarriesTheCredentials) {
    const std::string url = "https://origin.test/bearer/flaky.bin";
    std::atomic<int> attempts{0};
    mockHttp->setResponder(url, [&attempts](const HttpRequest& req) {
        if (getHeader(req.headers, "Authorization") != "Bearer retried") {
            return challenge(401, "Bearer");
        }
        if (++attempts == 1) {
            HttpResponse busy;
            busy.statusCode = 503;
            busy.error = "Service Unavailable";
            return busy;
        }
        return ok(kPayload);
    });

    GetOptions opts = withHeader("Authorization", "Bearer retried");
    RetryPolicy policy;
    policy.http.enabled = true;
    policy.http.maxRetries = 2;
    policy.http.backoffDelayMs = 1;
    policy.http.maxBackoffDelayMs = 1;
    opts.retry = policy;

    GetResult result = cache->get(url, opts);

    EXPECT_EQ(result.sizeBytes, static_cast<int64_t>(kPayload.size()));
    EXPECT_EQ(attempts.load(), 2);
    auto headers = seen(url);
    ASSERT_EQ(headers.size(), 2u);
    EXPECT_EQ(getHeader(headers[1], "Authorization"), "Bearer retried")
        << "the second attempt must be as authenticated as the first";
}

// Conditional revalidation is where credentials most easily go missing: the
// request is built from the stored entry rather than from the caller.
TEST_F(AuthTest, ConditionalRevalidationSendsTheTokenAlongsideIfNoneMatch) {
    const std::string url = "https://origin.test/bearer/etagged.json";
    mockHttp->setResponder(url, [](const HttpRequest& req) {
        if (getHeader(req.headers, "Authorization") != "Bearer conditional") {
            return challenge(401, "Bearer");
        }
        if (getHeader(req.headers, "If-None-Match") == "\"v1\"") {
            HttpResponse notModified;
            notModified.statusCode = 304;
            notModified.headers["etag"] = "\"v1\"";
            return notModified;
        }
        HttpResponse resp = ok(kPayload);
        resp.headers["etag"] = "\"v1\"";
        resp.headers["cache-control"] = "max-age=0";
        return resp;
    });

    GetOptions opts = withHeader("Authorization", "Bearer conditional");
    ASSERT_EQ(cache->get(url, opts).sizeBytes, static_cast<int64_t>(kPayload.size()));

    GetResult revalidated = cache->get(url, opts);
    EXPECT_EQ(revalidated.sizeBytes, static_cast<int64_t>(kPayload.size()));

    auto headers = seen(url);
    ASSERT_EQ(headers.size(), 2u);
    EXPECT_EQ(getHeader(headers[1], "If-None-Match"), "\"v1\"");
    EXPECT_EQ(getHeader(headers[1], "Authorization"), "Bearer conditional")
        << "a conditional GET is still a GET and still needs the credential";
}

// Credentials supplied once are persisted on the entry and replayed, so a
// later caller that knows only the URL still gets through. This is what makes
// a component able to refresh an asset it did not originally request.
TEST_F(AuthTest, StoredCredentialsAreReplayedWhenTheCallerOmitsThem) {
    const std::string url = "https://origin.test/bearer/replayed.bin";
    mockHttp->setResponder(url, [](const HttpRequest& req) {
        if (getHeader(req.headers, "Authorization") != "Bearer stored") {
            return challenge(401, "Bearer");
        }
        HttpResponse resp = ok(kPayload);
        resp.headers["cache-control"] = "max-age=0";  // forces the next get to revalidate
        return resp;
    });

    GetOptions opts = withHeader("Authorization", "Bearer stored");
    ASSERT_EQ(cache->get(url, opts).sizeBytes, static_cast<int64_t>(kPayload.size()));

    GetResult bare = cache->get(url);  // no headers this time
    EXPECT_EQ(bare.sizeBytes, static_cast<int64_t>(kPayload.size()));

    auto headers = seen(url);
    ASSERT_GE(headers.size(), 2u);
    EXPECT_EQ(getHeader(headers.back(), "Authorization"), "Bearer stored");
}

// The background half of the same promise. A stale-while-revalidate hit
// answers from cache and refreshes behind it — and that refresh is issued
// without a caller, so it can only be authenticated from the stored entry.
TEST_F(AuthTest, BackgroundRevalidationReplaysStoredCredentials) {
    const std::string url = "https://origin.test/bearer/swr.bin";
    std::atomic<int> unauthorized{0};
    mockHttp->setResponder(url, [&unauthorized](const HttpRequest& req) {
        if (getHeader(req.headers, "Authorization") != "Bearer swr") {
            ++unauthorized;
            return challenge(401, "Bearer");
        }
        HttpResponse resp = ok(kPayload);
        resp.headers["etag"] = "\"swr-v1\"";
        return resp;
    });

    GetOptions seed = withHeader("Authorization", "Bearer swr");
    seed.ttl = 0;  // immediately stale, so the next get lands in the SWR window
    ASSERT_EQ(cache->get(url, seed).sizeBytes, static_cast<int64_t>(kPayload.size()));

    GetOptions stale;
    stale.strategy = CacheStrategy::StaleWhileRevalidate;
    stale.strategySet = true;
    stale.ttl = 0;
    GetResult served = cache->get(url, stale);
    EXPECT_TRUE(served.fromCache);

    for (int i = 0; i < 100 && mockHttp->getRequestCount(url) < 2; ++i) {
        std::this_thread::sleep_for(std::chrono::milliseconds(10));
    }

    ASSERT_GE(mockHttp->getRequestCount(url), 2);
    EXPECT_EQ(unauthorized.load(), 0)
        << "the background refresh went out unauthenticated and 401'd";
    EXPECT_EQ(getHeader(seen(url).back(), "Authorization"), "Bearer swr");
}

// Network-only bypasses the cache for *bytes*, which is not the same as
// forgetting how to authenticate. A caller that fetched once with a token and
// then asks for a guaranteed-fresh copy should not have to restate it.
TEST_F(AuthTest, NetworkOnlyStillReplaysStoredCredentials) {
    const std::string url = "https://origin.test/bearer/always-fresh.bin";
    requireHeader(url, "Authorization", "Bearer network-only");

    GetOptions seeded = withHeader("Authorization", "Bearer network-only");
    ASSERT_EQ(cache->get(url, seeded).sizeBytes, static_cast<int64_t>(kPayload.size()));

    GetOptions bare;
    bare.strategy = CacheStrategy::NetworkOnly;
    bare.strategySet = true;
    GetResult fresh = cache->get(url, bare);

    EXPECT_FALSE(fresh.fromCache);
    EXPECT_EQ(fresh.sizeBytes, static_cast<int64_t>(kPayload.size()));
    EXPECT_EQ(getHeader(seen(url).back(), "Authorization"), "Bearer network-only");
}

// ─── Signed URLs ──────────────────────────────────────────────────────────
//
// The credential is in the URL rather than a header, which changes who is
// responsible for renewing it: the cache, not the caller.

// 403 recovery on a reused signature is covered in test_media_cache.cpp. What
// is pinned here is the other status a signer might use. `get()` treats only
// 403 as "the signature died"; `VideoMemberStore` treats 401 as well. The
// asymmetry is deliberate and matches the JS core, but it has two consequences
// worth stating out loud: an origin that answers 401 to an expired signature
// never self-heals on this path, and because network-first falls back to cache
// on failure, the caller is handed the copy fetched under the *old* signature
// rather than an error. Revocation, in other words, does not reach bytes that
// are already cached. If either of those ever changes, this is the test to edit.
TEST_F(AuthTest, A401OnAReusedSignatureNeitherReMintsNorInvalidatesTheCachedCopy) {
    const std::string logical = "https://origin.test/private/asset.mp4";
    const std::string first = "https://origin.test/signed/asset.mp4?sig=A";
    const std::string second = "https://origin.test/signed/asset.mp4?sig=B";

    const int64_t farFuture = std::chrono::duration_cast<std::chrono::milliseconds>(
                                  std::chrono::system_clock::now().time_since_epoch())
                                  .count() +
                              600'000;

    std::atomic<int> minted{0};
    GetOptions opts;
    opts.strategy = CacheStrategy::NetworkFirst;
    opts.strategySet = true;
    opts.resolveSignedUrl = [&minted, first, second, farFuture](const std::string&) {
        return SignedUrlResult{++minted == 1 ? first : second, farFuture};
    };

    mockHttp->setResponse(first, ok(kPayload));
    ASSERT_EQ(cache->get(logical, opts).sizeBytes, static_cast<int64_t>(kPayload.size()));
    ASSERT_EQ(minted.load(), 1);

    // The stored signature is still in date as far as the cache knows, but the
    // origin has decided otherwise — and says so with a 401.
    mockHttp->setResponse(first, challenge(401, "Bearer"));
    mockHttp->setResponse(second, ok(kPayload));

    GetResult afterRevocation = cache->get(logical, opts);
    EXPECT_EQ(minted.load(), 1) << "no free re-mint on 401 — only 403 counts as a dead signature";
    EXPECT_EQ(mockHttp->getRequestCount(second), 0);
    EXPECT_TRUE(afterRevocation.fromCache)
        << "network-first fell back to the copy the old signature fetched";
    EXPECT_EQ(afterRevocation.sizeBytes, static_cast<int64_t>(kPayload.size()));
}

TEST_F(AuthTest, ASignedUrlAndAnAuthHeaderCanBeUsedTogether) {
    const std::string key = "tenants/acme/logo.png";
    const std::string signedUrl = "https://origin.test/signed/logo.png?sig=abc";

    mockHttp->setResponder(signedUrl, [](const HttpRequest& req) {
        if (getHeader(req.headers, "X-Tenant") != "acme") return challenge(403, "Tenant");
        return ok(kPayload);
    });

    GetOptions opts = withHeader("X-Tenant", "acme");
    opts.cacheKey = key;
    opts.resolveSignedUrl = [signedUrl](const std::string&) {
        return SignedUrlResult{signedUrl, 0};
    };

    EXPECT_EQ(cache->get(signedUrl, opts).sizeBytes, static_cast<int64_t>(kPayload.size()));
    EXPECT_EQ(getHeader(seen(signedUrl)[0], "X-Tenant"), "acme");
}

// ─── Isolation, sharing, and what ends up on disk ─────────────────────────
//
// These pin behaviours rather than endorse them. Each one is a place where a
// reasonable person would guess wrong, so the test exists to make the guess
// unnecessary.

// Credentials are not part of the cache key. Two users hitting one URL share
// one entry, and the second one is served bytes fetched with the first one's
// token — without a request going out at all. Scoping is the caller's job, via
// `cacheKey`; the second half of this test is the supported way to do it.
TEST_F(AuthTest, TwoTokensShareOneEntryUnlessTheKeySeparatesThem) {
    const std::string url = "https://origin.test/bearer/shared.bin";
    mockHttp->setResponder(url, [](const HttpRequest& req) {
        return hasHeader(req.headers, "Authorization") ? ok(kPayload) : challenge(401, "Bearer");
    });

    ASSERT_EQ(cache->get(url, withHeader("Authorization", "Bearer alice")).sizeBytes,
              static_cast<int64_t>(kPayload.size()));

    GetResult bob = cache->get(url, withHeader("Authorization", "Bearer bob"));
    EXPECT_TRUE(bob.fromCache) << "bob is served alice's bytes; the token is not in the key";
    EXPECT_EQ(mockHttp->getRequestCount(url), 1);

    // The fix available to a caller: give each identity its own key.
    GetOptions perUser = withHeader("Authorization", "Bearer bob");
    perUser.cacheKey = "bob/shared.bin";
    GetResult scoped = cache->get(url, perUser);
    EXPECT_FALSE(scoped.fromCache);
    EXPECT_EQ(mockHttp->getRequestCount(url), 2);
}

// The same sharing, one layer down and harder to see: two concurrent gets for
// one key coalesce onto a single transfer, so only the first caller's
// credentials are ever sent.
TEST_F(AuthTest, ConcurrentCallersWithDifferentTokensCoalesceOntoOneRequest) {
    const std::string url = "https://origin.test/bearer/coalesced.bin";
    mockHttp->setResponder(url, [](const HttpRequest& req) {
        if (!hasHeader(req.headers, "Authorization")) return challenge(401, "Bearer");
        std::this_thread::sleep_for(std::chrono::milliseconds(60));
        return ok(kPayload);
    });

    std::atomic<int64_t> aliceBytes{0};
    std::atomic<int64_t> bobBytes{0};
    std::thread alice(
        [&] { aliceBytes = cache->get(url, withHeader("Authorization", "Bearer alice")).sizeBytes; });
    std::this_thread::sleep_for(std::chrono::milliseconds(10));
    std::thread bob(
        [&] { bobBytes = cache->get(url, withHeader("Authorization", "Bearer bob")).sizeBytes; });
    alice.join();
    bob.join();

    EXPECT_EQ(aliceBytes.load(), static_cast<int64_t>(kPayload.size()));
    EXPECT_EQ(bobBytes.load(), static_cast<int64_t>(kPayload.size()));
    EXPECT_EQ(mockHttp->getRequestCount(url), 1)
        << "deduplication is keyed on the cache key, so one token served both callers";
}

// Replay has a cost: the credential is written to the index, in clear, and
// stays there until the entry is evicted. Anyone choosing where `basePath`
// points needs to know that, so it is pinned rather than left to be discovered.
TEST_F(AuthTest, ACredentialSuppliedToGetIsPersistedInTheIndex) {
    const std::string url = "https://origin.test/bearer/persisted.bin";
    requireHeader(url, "Authorization", "Bearer written-to-disk");

    ASSERT_EQ(cache->get(url, withHeader("Authorization", "Bearer written-to-disk")).sizeBytes,
              static_cast<int64_t>(kPayload.size()));

    auto entry = cache->getMetadata(url);
    ASSERT_TRUE(entry.has_value());
    EXPECT_EQ(entry->requestHeaders.at("Authorization"), "Bearer written-to-disk");

    cache->flushIndex();

    bool foundOnDisk = false;
    for (const auto& file : fs::recursive_directory_iterator(tmpDir)) {
        if (!file.is_regular_file()) continue;
        std::ifstream in(file.path(), std::ios::binary);
        std::stringstream contents;
        contents << in.rdbuf();
        if (contents.str().find("Bearer written-to-disk") != std::string::npos) {
            foundOnDisk = true;
            break;
        }
    }
    EXPECT_TRUE(foundOnDisk)
        << "the token is stored in clear so revalidation can replay it — "
           "documented here so the trade-off is a decision, not a surprise";
}
