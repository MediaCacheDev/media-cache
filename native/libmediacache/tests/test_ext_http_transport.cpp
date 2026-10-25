// HTTP transports written in C (mediacache_ext.h): a vtable fed through an
// exchange, behind the PlatformHttp the core fetches with.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstddef>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <map>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/mediacache.h>

namespace fs = std::filesystem;

namespace {

/** A transport answering from a table, synchronously or from its own threads. */
struct TableTransport {
    enum class Mode { Inline, Threaded, Silent };

    Mode mode = Mode::Inline;
    std::map<std::string, std::string> bodies;  // url → body; missing = 404
    const char* failWith = nullptr;             // complete every request with this error
    size_t chunkSize = 3;
    bool holdAfterFirstChunk = false;           // wait for cancel before going on

    std::mutex mutex;
    std::condition_variable changed;
    std::vector<std::string> seenUrls;
    std::vector<std::string> seenMethods;
    std::map<std::string, std::string> lastHeaders;
    int64_t lastConnectTimeoutMs = 0;
    std::vector<std::string> cancelled;
    std::vector<mc_http_exchange_t*> silent;
    std::vector<std::thread> threads;
    bool stopReturned = false;
    std::atomic<int> destroyed{0};

    ~TableTransport() { joinAll(); }

    void joinAll() {
        for (auto& t : threads) t.join();
        threads.clear();
    }

    static std::string str(mc_str_t s) { return std::string(s.ptr, s.len); }

    void answer(const std::string& url, mc_http_exchange_t* exchange) {
        if (failWith != nullptr) {
            mc_http_complete(exchange, failWith);
            return;
        }
        auto it = bodies.find(url);
        const std::string body = it != bodies.end() ? it->second : "";
        const std::string length = std::to_string(body.size());
        const std::string lengthName = "Content-Length";
        mc_header_t headers[] = {{{lengthName.data(), lengthName.size()}, {length.data(), length.size()}}};
        mc_http_headers(exchange, it != bodies.end() ? 200 : 404, headers, 1);
        for (size_t at = 0; at < body.size(); at += chunkSize) {
            const size_t len = std::min(chunkSize, body.size() - at);
            if (mc_http_body(exchange, reinterpret_cast<const uint8_t*>(body.data() + at), len) != 0) {
                std::lock_guard<std::mutex> lock(mutex);
                stopReturned = true;
                break;
            }
            if (holdAfterFirstChunk && at == 0) {
                std::unique_lock<std::mutex> lock(mutex);
                changed.wait_for(lock, std::chrono::seconds(5), [&] { return !cancelled.empty(); });
            }
        }
        mc_http_complete(exchange, nullptr);
    }

    static void start(void* self, const mc_http_request_t* request, mc_http_exchange_t* exchange) {
        auto* t = static_cast<TableTransport*>(self);
        const std::string url = str(request->url);
        {
            std::lock_guard<std::mutex> lock(t->mutex);
            t->seenUrls.push_back(url);
            t->seenMethods.push_back(str(request->method));
            t->lastHeaders.clear();
            for (size_t i = 0; i < request->header_count; ++i) {
                t->lastHeaders[str(request->headers[i].name)] = str(request->headers[i].value);
            }
            t->lastConnectTimeoutMs = request->connect_timeout_ms;
            if (t->mode == Mode::Silent) {
                t->silent.push_back(exchange);
                return;
            }
            if (t->mode == Mode::Threaded) {
                t->threads.emplace_back([t, url, exchange] {
                    std::this_thread::sleep_for(std::chrono::milliseconds(10));
                    t->answer(url, exchange);
                });
                return;
            }
        }
        t->answer(url, exchange);
    }

    static void cancel(void* self, mc_str_t url) {
        auto* t = static_cast<TableTransport*>(self);
        std::lock_guard<std::mutex> lock(t->mutex);
        t->cancelled.push_back(str(url));
        t->changed.notify_all();
    }

    static void destroy(void* self) { static_cast<TableTransport*>(self)->destroyed++; }

    mc_http_transport_t wrap() {
        mc_http_transport_vtable_t vt{};
        vt.struct_size = sizeof(vt);
        vt.destroy = &TableTransport::destroy;
        vt.start = &TableTransport::start;
        vt.cancel = &TableTransport::cancel;
        return mc_http_transport_wrap(&vt, this);
    }
};

std::string readAll(const char* path) {
    std::ifstream in(path, std::ios::binary);
    return std::string(std::istreambuf_iterator<char>(in), std::istreambuf_iterator<char>());
}

class ExtHttpTransport : public ::testing::Test {
protected:
    void SetUp() override {
        dir_ = fs::temp_directory_path() /
               ("mc_ext_http_" +
                std::to_string(std::chrono::steady_clock::now().time_since_epoch().count()));
        fs::create_directories(dir_);
        base_ = dir_.string();
        mc_config_init(&config_);
        config_.base_path = base_.c_str();
        config_.retry_config_json = "{\"transport\":{\"enabled\":false},\"http\":{\"enabled\":false}}";
    }
    void TearDown() override {
        std::error_code ec;
        fs::remove_all(dir_, ec);
    }

    mc_cache_t create(TableTransport& transport) {
        mc_http_transport_t handle = transport.wrap();
        EXPECT_NE(handle, nullptr) << mc_last_error();
        config_.http = handle;
        mc_cache_t cache = mc_create(&config_);
        mc_http_transport_release(handle);
        EXPECT_NE(cache, nullptr) << mc_last_error();
        return cache;
    }

    fs::path dir_;
    std::string base_;
    mc_config_t config_{};
};

const std::string kUrl = "https://cdn.example.com/a.bin";
const std::string kBody = "hello, transport";

}  // namespace

TEST_F(ExtHttpTransport, AnInlineAnswerIsStoredWhole) {
    TableTransport transport;
    transport.bodies[kUrl] = kBody;
    mc_cache_t cache = create(transport);

    mc_get_result_t r = mc_get(cache, kUrl.c_str(), nullptr);
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(readAll(r.uri), kBody);
    EXPECT_EQ(transport.seenUrls, std::vector<std::string>{kUrl});
    EXPECT_EQ(transport.seenMethods.front(), "GET");
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, AnAnswerFromAnotherThreadArrivesInChunks) {
    TableTransport transport;
    transport.mode = TableTransport::Mode::Threaded;
    transport.chunkSize = 1;
    transport.bodies[kUrl] = kBody;
    mc_cache_t cache = create(transport);

    mc_get_result_t r = mc_get(cache, kUrl.c_str(), nullptr);
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(readAll(r.uri), kBody);
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, TheRequestCarriesItsHeadersAndTimeouts) {
    TableTransport transport;
    transport.bodies[kUrl] = kBody;
    config_.connect_timeout_ms = 1234;
    mc_cache_t cache = create(transport);
    const char* keys[] = {"Authorization"};
    const char* values[] = {"Bearer abc"};
    mc_get_options_t options;
    mc_get_options_init(&options);
    options.header_keys = keys;
    options.header_values = values;
    options.header_count = 1;

    mc_get_result_t r = mc_get(cache, kUrl.c_str(), &options);
    ASSERT_EQ(r.error, nullptr) << r.error;
    EXPECT_EQ(transport.lastHeaders["Authorization"], "Bearer abc");
    EXPECT_EQ(transport.lastConnectTimeoutMs, 1234);
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, AnHttpStatusIsAResponseNotATransportError) {
    TableTransport transport;
    mc_cache_t cache = create(transport);

    mc_get_result_t r = mc_get(cache, kUrl.c_str(), nullptr);
    ASSERT_NE(r.error, nullptr);
    EXPECT_NE(std::string(r.error).find("404"), std::string::npos) << r.error;
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, ATransportErrorFailsTheGet) {
    TableTransport transport;
    transport.failWith = "connection reset by peer";
    mc_cache_t cache = create(transport);

    mc_get_result_t r = mc_get(cache, kUrl.c_str(), nullptr);
    ASSERT_NE(r.error, nullptr);
    EXPECT_NE(std::string(r.error).find("connection reset by peer"), std::string::npos) << r.error;
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, ASilentTransportIsAbandonedAndCancelled) {
    TableTransport transport;
    transport.mode = TableTransport::Mode::Silent;
    config_.connect_timeout_ms = 50;
    config_.stall_timeout_ms = 50;
    mc_cache_t cache = create(transport);

    const auto startedAt = std::chrono::steady_clock::now();
    mc_get_result_t r = mc_get(cache, kUrl.c_str(), nullptr);
    EXPECT_NE(r.error, nullptr);
    EXPECT_LT(std::chrono::steady_clock::now() - startedAt, std::chrono::seconds(5));
    {
        std::lock_guard<std::mutex> lock(transport.mutex);
        EXPECT_EQ(transport.cancelled, std::vector<std::string>{kUrl});
    }

    // A late answer lands on an exchange nobody waits for.
    for (mc_http_exchange_t* exchange : transport.silent) {
        mc_http_headers(exchange, 200, nullptr, 0);
        EXPECT_NE(mc_http_body(exchange, reinterpret_cast<const uint8_t*>("x"), 1), 0);
        mc_http_complete(exchange, nullptr);
    }
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, CancellingStopsTheBody) {
    TableTransport transport;
    transport.mode = TableTransport::Mode::Threaded;
    transport.holdAfterFirstChunk = true;
    transport.bodies[kUrl] = kBody;
    mc_cache_t cache = create(transport);

    std::thread canceller([&] {
        for (int i = 0; i < 500; ++i) {
            {
                std::lock_guard<std::mutex> lock(transport.mutex);
                if (!transport.seenUrls.empty()) break;
            }
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(30));
        mc_cancel_all_downloads(cache);
    });
    mc_get_result_t r = mc_get(cache, kUrl.c_str(), nullptr);
    canceller.join();
    transport.joinAll();

    EXPECT_NE(r.error, nullptr);
    std::lock_guard<std::mutex> lock(transport.mutex);
    EXPECT_FALSE(transport.cancelled.empty());
    EXPECT_TRUE(transport.stopReturned) << "mc_http_body said stop";
    mc_destroy(cache);
}

TEST_F(ExtHttpTransport, OneTransportServesTwoCachesAndIsDestroyedWithTheLast) {
    TableTransport transport;
    transport.bodies[kUrl] = kBody;
    mc_http_transport_t handle = transport.wrap();
    config_.http = handle;
    mc_cache_t first = mc_create(&config_);
    const fs::path secondDir = dir_ / "second";
    const std::string secondBase = secondDir.string();
    config_.base_path = secondBase.c_str();
    mc_cache_t second = mc_create(&config_);
    mc_http_transport_release(handle);
    ASSERT_NE(first, nullptr);
    ASSERT_NE(second, nullptr);

    EXPECT_EQ(mc_get(first, kUrl.c_str(), nullptr).error, nullptr);
    EXPECT_EQ(mc_get(second, kUrl.c_str(), nullptr).error, nullptr);
    EXPECT_EQ(transport.seenUrls.size(), 2u);

    mc_destroy(first);
    EXPECT_EQ(transport.destroyed.load(), 0);
    mc_destroy(second);
    EXPECT_EQ(transport.destroyed.load(), 1);
}

TEST(ExtHttpTransportWrap, AVtableWithoutStartIsRejected) {
    mc_http_transport_vtable_t vt{};
    vt.struct_size = sizeof(vt);
    EXPECT_EQ(mc_http_transport_wrap(&vt, nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);

    vt.start = [](void*, const mc_http_request_t*, mc_http_exchange_t*) {};
    vt.struct_size = offsetof(mc_http_transport_vtable_t, start);
    EXPECT_EQ(mc_http_transport_wrap(&vt, nullptr), nullptr) << "start lies past struct_size";
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);

    vt.struct_size = sizeof(vt);
    mc_http_transport_t handle = mc_http_transport_wrap(&vt, nullptr);
    EXPECT_NE(handle, nullptr) << mc_last_error();
    mc_http_transport_release(handle);
    mc_http_transport_release(nullptr);
}
