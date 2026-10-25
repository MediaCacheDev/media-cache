// The shared model behind host callbacks: the call object a URL signer
// answers through, and the factory registries C++ extensions register into.
//
// These run against `ext::Call` with a stand-in host - the callback a signer
// would be - so each completion path (before return, later, late, never) can
// be driven exactly.

#include <gtest/gtest.h>

#include <atomic>
#include <chrono>
#include <cstring>
#include <filesystem>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <mediacache/boundary.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/extension.h>
#include <mediacache/factory_registry.h>
#include <mediacache/log_events.h>
#include <mediacache/logging.h>
#include <mediacache/mediacache.h>
#include <mediacache/storage_adapter.h>

namespace fs = std::filesystem;
using namespace mediacache;

namespace {

struct Record {
    std::string event;
    std::map<std::string, std::string> fields;
};

class Recorder {
public:
    std::vector<Record> withEvent(const std::string& event) const {
        std::lock_guard<std::mutex> lock(mutex_);
        std::vector<Record> out;
        for (const auto& r : records_) {
            if (r.event == event) out.push_back(r);
        }
        return out;
    }

    static void callback(int, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<Recorder*>(userData);
        Record r;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            r.fields[f.key] = f.type == MC_FIELD_STR ? std::string(f.s) : std::to_string(f.i);
        }
        std::lock_guard<std::mutex> lock(self->mutex_);
        self->records_.push_back(std::move(r));
    }

private:
    mutable std::mutex mutex_;
    std::vector<Record> records_;
};

/** Records what reaches the process-wide sink, for the duration of a test. */
class ProcessLog : public ::testing::Test {
protected:
    void SetUp() override {
        mc_set_log_callback(&Recorder::callback, &recorder);
        mc_set_log_level(MC_LOG_TRACE);
    }
    void TearDown() override {
        mc_set_log_callback(nullptr, nullptr);
        mc_set_log_level(0);
    }
    Recorder recorder;
};

ext::Site site(const char* method = "sign_url") { return ext::Site{"url-signer", "test", method}; }

constexpr int64_t kLong = 5'000;

// Waits on `call`, expecting an ExtensionError, and returns it.
ExtensionError waitForError(ext::Call& call) {
    try {
        call.wait();
    } catch (const ExtensionError& e) {
        return e;
    }
    ADD_FAILURE() << "wait() did not throw ExtensionError";
    return ExtensionError("", "");
}

}  // namespace

// ─── Answering before the callback returns ─────────────────────────────

TEST(ExtCall, CompletionCarriesItsResult) {
    ext::Call call(kLong, site());

    mc_call_set_int(call.get(), 42);
    mc_call_set_bytes(call.get(), "https://signed", 14);
    mc_call_complete(call.get(), MC_CALL_OK);

    const ext::Result& result = call.wait();
    EXPECT_EQ(result.status, MC_CALL_OK);
    EXPECT_TRUE(result.hasInt);
    EXPECT_EQ(result.intValue, 42);
    EXPECT_TRUE(result.hasBytes);
    EXPECT_EQ(result.bytes, "https://signed");
}

TEST(ExtCall, NotFoundIsTheCallersToInterpret) {
    ext::Call call(kLong, site());
    mc_call_complete(call.get(), MC_CALL_NOT_FOUND);
    EXPECT_EQ(call.wait().status, MC_CALL_NOT_FOUND);
}

TEST(ExtCall, FailWithACodeBecomesThatCode) {
    ext::Call call(kLong, site());
    mc_call_fail(call.get(), MC_ERROR_CONFIG_ERROR, "no key for this tenant");

    const ExtensionError e = waitForError(call);
    EXPECT_STREQ(e.code(), MC_ERROR_CONFIG_ERROR);
    EXPECT_STREQ(e.what(), "url-signer \"test\" sign_url: no key for this tenant");
    EXPECT_STREQ(boundary::codeForException(e), MC_ERROR_CONFIG_ERROR);
}

TEST(ExtCall, FailWithoutACodeIsExtensionFailed) {
    ext::Call call(kLong, site());
    mc_call_fail(call.get(), nullptr, nullptr);

    const ExtensionError e = waitForError(call);
    EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_FAILED);
    EXPECT_STREQ(e.what(), "url-signer \"test\" sign_url: failed");
}

TEST(ExtCall, FailedStatusWithoutFailIsExtensionFailed) {
    ext::Call call(kLong, site());
    mc_call_complete(call.get(), MC_CALL_FAILED);
    EXPECT_STREQ(waitForError(call).code(), MC_ERROR_EXTENSION_FAILED);
}

TEST(ExtCall, UnknownStatusIsAFailure) {
    ext::Call call(kLong, site());
    mc_call_complete(call.get(), 17);

    const ExtensionError e = waitForError(call);
    EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_FAILED);
    EXPECT_NE(std::string(e.what()).find("unknown status 17"), std::string::npos);
}

TEST(ExtCall, AnUnnamedExtensionIsNamedByKindAlone) {
    ext::Call call(kLong, ext::Site{"url-signer", "", "sign_url"});
    mc_call_fail(call.get(), nullptr, "nope");
    EXPECT_STREQ(waitForError(call).what(), "url-signer sign_url: nope");
}

TEST(ExtCall, CompletionIsFinalAndLaterSettersAreIgnored) {
    ext::Call call(kLong, site());
    mc_call_complete(call.get(), MC_CALL_OK);

    mc_call_set_int(call.get(), 7);
    mc_call_set_bytes(call.get(), "late", 4);
    mc_call_fail(call.get(), MC_ERROR_STORAGE_ERROR, "late");

    const ext::Result& result = call.wait();
    EXPECT_EQ(result.status, MC_CALL_OK);
    EXPECT_FALSE(result.hasInt);
    EXPECT_FALSE(result.hasBytes);
}

// ─── Answering later ───────────────────────────────────────────────────

TEST(ExtCall, CompletionFromAnotherThread) {
    ext::Call call(kLong, site());
    mc_str_t key{};
    {
        const std::string scoped = "the-key";
        key = call.input(scoped);
        EXPECT_NE(key.ptr, scoped.data()) << "inputs are copied, so they outlive the callback";
    }

    std::string seenKey;
    std::thread host([&, raw = call.get()] {
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        seenKey.assign(key.ptr, key.len);
        mc_call_set_int(raw, 5);
        mc_call_complete(raw, MC_CALL_OK);
    });

    const ext::Result& result = call.wait();
    host.join();
    EXPECT_EQ(result.intValue, 5);
    EXPECT_EQ(seenKey, "the-key");
}

TEST(ExtCall, ACallAlreadyCompletedDoesNotWait) {
    ext::Call call(60'000, site());
    mc_call_complete(call.get(), MC_CALL_OK);

    const auto start = std::chrono::steady_clock::now();
    EXPECT_EQ(call.wait().status, MC_CALL_OK);
    EXPECT_LT(std::chrono::steady_clock::now() - start, std::chrono::seconds(1));
}

TEST_F(ProcessLog, TimeoutFailsTheCallAndALateCompletionIsSafe) {
    const int64_t before = ext::liveCalls();
    mc_call_t* pending = nullptr;
    {
        ext::Call call(50, site());
        pending = call.get();

        const ExtensionError e = waitForError(call);
        EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_TIMEOUT);
        EXPECT_STREQ(boundary::codeForException(e), MC_ERROR_EXTENSION_TIMEOUT);
        EXPECT_NE(std::string(e.what()).find("within 50 ms"), std::string::npos);
    }
    const auto records = recorder.withEvent(MC_LOG_EVENT_EXTENSION_CALL_TIMED_OUT);
    ASSERT_EQ(records.size(), 1u);
    EXPECT_EQ(records[0].fields.at("method"), "sign_url");
    EXPECT_EQ(records[0].fields.at("durationMs"), "50");
    EXPECT_EQ(records[0].fields.at("extensionKind"), "url-signer");

    // The core's side is gone; the call is not, until the host lets go.
    EXPECT_EQ(ext::liveCalls(), before + 1);
    mc_call_set_bytes(pending, "too late", 8);
    mc_call_complete(pending, MC_CALL_OK);
    EXPECT_EQ(ext::liveCalls(), before);
}

TEST(ExtCall, CallsAreFreedOnEveryPath) {
    const int64_t before = ext::liveCalls();
    {
        ext::Call call(kLong, site());
        mc_call_complete(call.get(), MC_CALL_OK);
        call.wait();
    }
    {
        ext::Call call(kLong, site());
        mc_call_fail(call.get(), nullptr, "x");
        waitForError(call);
    }
    {
        ext::Call call(kLong, site());
        std::thread host([raw = call.get()] { mc_call_complete(raw, MC_CALL_OK); });
        call.wait();
        host.join();
    }
    EXPECT_EQ(ext::liveCalls(), before);
}

TEST(ExtCall, SettersAndCompletionTolerateNull) {
    mc_call_set_int(nullptr, 1);
    mc_call_set_bytes(nullptr, "x", 1);
    mc_call_complete(nullptr, MC_CALL_OK);
    mc_call_fail(nullptr, nullptr, nullptr);
}

TEST(ExtCall, AbiVersionMatchesTheHeader) { EXPECT_EQ(mc_ext_abi_version(), MC_EXT_ABI_VERSION); }

// ─── Factory registries ────────────────────────────────────────────────

namespace {

struct Widget {
    std::string madeBy;
};

FactoryRegistry<Widget>::Factory makes(const std::string& name) {
    return [name](const ScalarConfig&) { return std::make_shared<Widget>(Widget{name}); };
}

}  // namespace

TEST(FactoryRegistry, RegistersCreatesAndUnregisters) {
    FactoryRegistry<Widget> registry("widget");
    EXPECT_FALSE(registry.has("a"));
    EXPECT_EQ(registry.create("a", {}), nullptr);

    registry.add("a", makes("a"));
    EXPECT_TRUE(registry.has("a"));
    EXPECT_EQ(registry.create("a", {})->madeBy, "a");

    EXPECT_TRUE(registry.remove("a"));
    EXPECT_FALSE(registry.remove("a"));
    EXPECT_FALSE(registry.has("a"));
}

TEST(FactoryRegistry, IgnoresAnEmptyNameOrFactory) {
    FactoryRegistry<Widget> registry("widget");
    registry.add("", makes("x"));
    registry.add("a", nullptr);
    EXPECT_FALSE(registry.has(""));
    EXPECT_FALSE(registry.has("a"));
}

TEST_F(ProcessLog, OverridingABuiltInIsLoggedAndUnregisteringRestoresIt) {
    FactoryRegistry<Widget> registry("widget", {{"builtin", makes("builtin")}});
    EXPECT_FALSE(registry.remove("builtin")) << "a built-in itself cannot be unregistered";

    registry.add("custom", makes("custom"));
    EXPECT_TRUE(recorder.withEvent(MC_LOG_EVENT_EXTENSION_BUILTIN_OVERRIDDEN).empty());

    registry.add("builtin", makes("override"));
    EXPECT_EQ(registry.create("builtin", {})->madeBy, "override");
    const auto records = recorder.withEvent(MC_LOG_EVENT_EXTENSION_BUILTIN_OVERRIDDEN);
    ASSERT_EQ(records.size(), 1u);
    EXPECT_EQ(records[0].fields.at("extensionKind"), "widget");
    EXPECT_EQ(records[0].fields.at("typeName"), "builtin");

    EXPECT_TRUE(registry.remove("builtin"));
    EXPECT_TRUE(registry.has("builtin"));
    EXPECT_EQ(registry.create("builtin", {})->madeBy, "builtin");
}

TEST(FactoryRegistry, AFactoryMayUseTheRegistryItIsCalledFrom) {
    FactoryRegistry<Widget> registry("widget");
    registry.add("inner", makes("inner"));
    registry.add("outer", [&registry](const ScalarConfig& config) {
        auto inner = registry.create("inner", config);
        return std::make_shared<Widget>(Widget{"outer+" + inner->madeBy});
    });
    EXPECT_EQ(registry.create("outer", {})->madeBy, "outer+inner");
}

TEST(FactoryRegistry, ConcurrentRegistrationAndCreation) {
    FactoryRegistry<Widget> registry("widget", {{"builtin", makes("builtin")}});
    std::atomic<bool> stop{false};
    std::atomic<int> created{0};

    std::vector<std::thread> threads;
    for (int t = 0; t < 4; ++t) {
        threads.emplace_back([&, t] {
            const std::string name = "type-" + std::to_string(t);
            while (!stop.load()) {
                registry.add(name, makes(name));
                registry.add("builtin", makes(name));
                if (registry.create(name, {})) created.fetch_add(1);
                registry.remove(name);
                registry.remove("builtin");
            }
        });
    }
    for (int t = 0; t < 4; ++t) {
        threads.emplace_back([&] {
            while (!stop.load()) {
                ASSERT_NE(registry.create("builtin", {}), nullptr);
            }
        });
    }
    std::this_thread::sleep_for(std::chrono::milliseconds(200));
    stop.store(true);
    for (auto& thread : threads) thread.join();

    EXPECT_GT(created.load(), 0);
    EXPECT_EQ(registry.create("builtin", {})->madeBy, "builtin");
}

TEST(FactoryRegistry, StorageBuiltInCanBeOverriddenAndRestored) {
    const fs::path dir = fs::temp_directory_path() / "mc_ext_registry_test";
    const ScalarConfig config{{"dataDir", dir.string()}};
    auto nothing = [](const ScalarConfig&) -> std::shared_ptr<IStorageAdapter> { return nullptr; };

    registerStorageAdapterFactory(FilesystemStorageAdapter::kTypeName, nothing);
    EXPECT_EQ(createStorageAdapterFromFactory(FilesystemStorageAdapter::kTypeName, config), nullptr);

    EXPECT_TRUE(unregisterStorageAdapterFactory(FilesystemStorageAdapter::kTypeName));
    EXPECT_FALSE(unregisterStorageAdapterFactory(FilesystemStorageAdapter::kTypeName));
    EXPECT_TRUE(hasStorageAdapterFactory(FilesystemStorageAdapter::kTypeName));
    auto restored = createStorageAdapterFromFactory(FilesystemStorageAdapter::kTypeName, config);
    EXPECT_NE(std::dynamic_pointer_cast<FilesystemStorageAdapter>(restored), nullptr);

    std::error_code ec;
    fs::remove_all(dir, ec);
}

TEST(FactoryRegistry, StrategyBuiltInTypesStayReserved) {
    auto nothing = [](const ScalarConfig&) -> std::shared_ptr<ICacheStrategy> { return nullptr; };
    EXPECT_FALSE(registerCacheStrategyFactory(CacheStrategy::CacheFirst, nothing));
    EXPECT_FALSE(unregisterCacheStrategyFactory(CacheStrategy::CacheFirst));

    EXPECT_TRUE(registerCacheStrategyFactory("ext-test-strategy", nothing));
    EXPECT_TRUE(hasCacheStrategyFactory("ext-test-strategy"));
    EXPECT_TRUE(unregisterCacheStrategyFactory("ext-test-strategy"));
    EXPECT_FALSE(hasCacheStrategyFactory("ext-test-strategy"));
}
