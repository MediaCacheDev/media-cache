// The shared model behind C-implemented extensions: the call object a vtable
// method reports through, and the factory registries extensions register into.
//
// These run against `ext::Call` with a stand-in host - the function a vtable
// method would be - rather than through a real shim, so each completion path
// (synchronous, deferred, late, missing) can be driven exactly.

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
    Recorder() : target_(std::make_shared<log::LogTarget>()) {
        target_->setSink(&Recorder::callback, this);
        target_->setLevel(MC_LOG_TRACE);
    }

    log::Logger logger() const { return log::Logger(target_); }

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
    std::shared_ptr<log::LogTarget> target_;
    mutable std::mutex mutex_;
    std::vector<Record> records_;
};

ext::Site site(const char* method = "write_at") { return ext::Site{"storage-adapter", "test", method}; }

ext::CallPolicy syncPolicy(const Recorder& recorder) {
    ext::CallPolicy policy;
    policy.log = recorder.logger();
    return policy;
}

ext::CallPolicy deferringPolicy(const Recorder& recorder, int64_t timeoutMs) {
    ext::CallPolicy policy = syncPolicy(recorder);
    policy.defers = true;
    policy.timeoutMs = timeoutMs;
    return policy;
}

mc_str_t str(const char* s) { return mc_str_t{s, std::strlen(s)}; }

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

// ─── Synchronous calls ─────────────────────────────────────────────────

TEST(ExtCall, SynchronousCompletionCarriesItsResult) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());

    mc_call_set_int(call.get(), 42);
    mc_call_set_bytes(call.get(), "record", 6);
    mc_call_complete(call.get(), MC_CALL_OK);

    const ext::Result& result = call.wait();
    EXPECT_EQ(result.status, MC_CALL_OK);
    EXPECT_TRUE(result.hasInt);
    EXPECT_EQ(result.intValue, 42);
    EXPECT_TRUE(result.hasBytes);
    EXPECT_EQ(result.bytes, "record");
}

TEST(ExtCall, NotFoundAndUnsupportedAreTheCallersToInterpret) {
    Recorder recorder;
    for (int status : {MC_CALL_NOT_FOUND, MC_CALL_UNSUPPORTED}) {
        ext::Call call(syncPolicy(recorder), site());
        mc_call_complete(call.get(), status);
        EXPECT_EQ(call.wait().status, status);
    }
}

TEST(ExtCall, SynchronousInputsAreBorrowed) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());
    const std::string key = "the-key";
    uint8_t buffer[4] = {};

    EXPECT_EQ(call.input(key).ptr, key.data());
    EXPECT_EQ(call.input(buffer, sizeof buffer), buffer);
    EXPECT_EQ(call.output(buffer, sizeof buffer), buffer);
}

TEST(ExtCall, ListRowsAreCopiedWithTheirArity) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site("list"));
    {
        char first[] = "parent";
        char second[] = "child";
        char third[] = "{}";
        mc_call_push_str(call.get(), str(first));
        mc_call_push_pair(call.get(), str(first), str(second));
        mc_call_push_triple(call.get(), str(first), str(second), str(third));
        std::memset(first, 'x', sizeof first - 1);
        std::memset(second, 'x', sizeof second - 1);
    }
    mc_call_push_str(call.get(), mc_str_t{nullptr, 0});
    mc_call_complete(call.get(), MC_CALL_OK);

    const auto& rows = call.wait().rows;
    ASSERT_EQ(rows.size(), 4u);
    EXPECT_EQ(rows[0].arity, 1);
    EXPECT_EQ(rows[0].first, "parent");
    EXPECT_EQ(rows[1].arity, 2);
    EXPECT_EQ(rows[1].second, "child");
    EXPECT_EQ(rows[2].arity, 3);
    EXPECT_EQ(rows[2].third, "{}");
    EXPECT_EQ(rows[3].first, "");
}

TEST(ExtCall, FailWithACodeBecomesThatCode) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());
    mc_call_fail(call.get(), MC_ERROR_STORAGE_ERROR, "disk full");

    const ExtensionError e = waitForError(call);
    EXPECT_STREQ(e.code(), MC_ERROR_STORAGE_ERROR);
    EXPECT_STREQ(e.what(), "storage-adapter \"test\" write_at: disk full");
    EXPECT_STREQ(boundary::codeForException(e), MC_ERROR_STORAGE_ERROR);
}

TEST(ExtCall, FailWithoutACodeIsExtensionFailed) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());
    mc_call_fail(call.get(), nullptr, nullptr);

    const ExtensionError e = waitForError(call);
    EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_FAILED);
    EXPECT_STREQ(e.what(), "storage-adapter \"test\" write_at: failed");
}

TEST(ExtCall, FailedStatusWithoutFailIsExtensionFailed) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());
    mc_call_complete(call.get(), MC_CALL_FAILED);
    EXPECT_STREQ(waitForError(call).code(), MC_ERROR_EXTENSION_FAILED);
}

TEST(ExtCall, UnknownStatusIsAFailure) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());
    mc_call_complete(call.get(), 17);

    const ExtensionError e = waitForError(call);
    EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_FAILED);
    EXPECT_NE(std::string(e.what()).find("unknown status 17"), std::string::npos);
}

TEST(ExtCall, AnUnnamedExtensionIsNamedByKindAlone) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), ext::Site{"cache-plugin", "", "on_hit"});
    mc_call_fail(call.get(), nullptr, "nope");
    EXPECT_STREQ(waitForError(call).what(), "cache-plugin on_hit: nope");
}

TEST(ExtCall, CompletionIsFinalAndLaterSettersAreIgnored) {
    Recorder recorder;
    ext::Call call(syncPolicy(recorder), site());
    mc_call_complete(call.get(), MC_CALL_OK);

    mc_call_set_int(call.get(), 7);
    mc_call_set_bytes(call.get(), "late", 4);
    mc_call_push_str(call.get(), str("late"));
    mc_call_fail(call.get(), MC_ERROR_STORAGE_ERROR, "late");

    const ext::Result& result = call.wait();
    EXPECT_EQ(result.status, MC_CALL_OK);
    EXPECT_FALSE(result.hasInt);
    EXPECT_FALSE(result.hasBytes);
    EXPECT_TRUE(result.rows.empty());
}

TEST(ExtCall, ReturningWithoutCompletingIsABugThatIsLogged) {
    Recorder recorder;
    const int64_t before = ext::liveCalls();
    mc_call_t* abandoned = nullptr;
    {
        ext::Call call(syncPolicy(recorder), site("read_at"));
        abandoned = call.get();

        const ExtensionError e = waitForError(call);
        EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_FAILED);
        EXPECT_NE(std::string(e.what()).find("without completing"), std::string::npos);
    }
    const auto records = recorder.withEvent(MC_LOG_EVENT_EXTENSION_CALL_INCOMPLETE);
    ASSERT_EQ(records.size(), 1u);
    EXPECT_EQ(records[0].fields.at("method"), "read_at");
    EXPECT_EQ(records[0].fields.at("extensionKind"), "storage-adapter");
    EXPECT_EQ(records[0].fields.at("typeName"), "test");

    // The host still holds its reference, so the call outlives the shim; if
    // the host does complete it after all, that is safe and frees it.
    EXPECT_EQ(ext::liveCalls(), before + 1);
    mc_call_complete(abandoned, MC_CALL_OK);
    EXPECT_EQ(ext::liveCalls(), before);
}

// ─── Deferred calls ────────────────────────────────────────────────────

TEST(ExtCall, DeferredCompletionFromAnotherThread) {
    Recorder recorder;
    ext::Call call(deferringPolicy(recorder, 5'000), site("read_at"));
    uint8_t dst[5] = {};
    mc_str_t key{};
    uint8_t* out = nullptr;
    {
        const std::string scoped = "the-key";
        key = call.input(scoped);
        EXPECT_NE(key.ptr, scoped.data()) << "a deferring host's inputs must be copied";
        out = call.output(dst, sizeof dst);
        EXPECT_NE(out, dst);
    }

    std::string seenKey;
    std::thread host([&, raw = call.get()] {
        std::this_thread::sleep_for(std::chrono::milliseconds(20));
        seenKey.assign(key.ptr, key.len);
        std::memcpy(out, "bytes", 5);
        mc_call_set_int(raw, 5);
        mc_call_complete(raw, MC_CALL_OK);
    });

    const ext::Result& result = call.wait();
    host.join();
    EXPECT_EQ(result.intValue, 5);
    EXPECT_EQ(seenKey, "the-key");
    EXPECT_EQ(std::string(reinterpret_cast<char*>(dst), sizeof dst), "bytes");
}

TEST(ExtCall, DeferredCallAlreadyCompletedDoesNotWait) {
    Recorder recorder;
    ext::Call call(deferringPolicy(recorder, 60'000), site());
    mc_call_complete(call.get(), MC_CALL_OK);

    const auto start = std::chrono::steady_clock::now();
    EXPECT_EQ(call.wait().status, MC_CALL_OK);
    EXPECT_LT(std::chrono::steady_clock::now() - start, std::chrono::seconds(1));
}

TEST(ExtCall, TimeoutFailsTheCallAndALateCompletionIsSafe) {
    Recorder recorder;
    const int64_t before = ext::liveCalls();
    mc_call_t* pending = nullptr;
    uint8_t* hostBuffer = nullptr;
    {
        uint8_t dst[8] = {};
        ext::Call call(deferringPolicy(recorder, 50), site("read_at"));
        pending = call.get();
        hostBuffer = call.output(dst, sizeof dst);

        const ExtensionError e = waitForError(call);
        EXPECT_STREQ(e.code(), MC_ERROR_EXTENSION_TIMEOUT);
        EXPECT_STREQ(boundary::codeForException(e), MC_ERROR_EXTENSION_TIMEOUT);
        EXPECT_NE(std::string(e.what()).find("within 50 ms"), std::string::npos);
    }
    const auto records = recorder.withEvent(MC_LOG_EVENT_EXTENSION_CALL_TIMED_OUT);
    ASSERT_EQ(records.size(), 1u);
    EXPECT_EQ(records[0].fields.at("method"), "read_at");
    EXPECT_EQ(records[0].fields.at("durationMs"), "50");

    // The shim and its destination buffer are gone; the host's buffer and the
    // call are not, until the host lets go.
    EXPECT_EQ(ext::liveCalls(), before + 1);
    std::memcpy(hostBuffer, "too late", 8);
    mc_call_set_int(pending, 8);
    mc_call_complete(pending, MC_CALL_OK);
    EXPECT_EQ(ext::liveCalls(), before);
}

TEST(ExtCall, CallsAreFreedOnEveryPath) {
    Recorder recorder;
    const int64_t before = ext::liveCalls();
    {
        ext::Call call(syncPolicy(recorder), site());
        mc_call_complete(call.get(), MC_CALL_OK);
        call.wait();
    }
    {
        ext::Call call(syncPolicy(recorder), site());
        mc_call_fail(call.get(), nullptr, "x");
        waitForError(call);
    }
    {
        ext::Call call(deferringPolicy(recorder, 5'000), site());
        std::thread host([raw = call.get()] { mc_call_complete(raw, MC_CALL_OK); });
        call.wait();
        host.join();
    }
    EXPECT_EQ(ext::liveCalls(), before);
}

TEST(ExtCall, SettersAndCompletionTolerateNull) {
    mc_call_set_int(nullptr, 1);
    mc_call_set_bytes(nullptr, "x", 1);
    mc_call_push_str(nullptr, str("x"));
    mc_call_push_pair(nullptr, str("x"), str("y"));
    mc_call_push_triple(nullptr, str("x"), str("y"), str("z"));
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

class FactoryRegistryLog : public ::testing::Test {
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

TEST_F(FactoryRegistryLog, OverridingABuiltInIsLoggedAndUnregisteringRestoresIt) {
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
