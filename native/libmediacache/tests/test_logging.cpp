#include <gtest/gtest.h>
#include <stdexcept>

#include <atomic>
#include <filesystem>
#include <string>
#include <thread>
#include <vector>

#include "mediacache/boundary.h"
#include "mediacache/config_json.h"
#include "mediacache/logging.h"
#include "mediacache/media_cache.h"
#include "mediacache/mediacache.h"

using namespace mediacache;

namespace {

struct Record {
    int level = 0;
    std::string event;
    std::vector<std::pair<std::string, std::string>> fields;

    std::string field(const std::string& key) const {
        for (const auto& f : fields) {
            if (f.first == key) return f.second;
        }
        return {};
    }
    bool has(const std::string& key) const {
        for (const auto& f : fields) {
            if (f.first == key) return true;
        }
        return false;
    }
};

/**
 * A sink that keeps what it is given - the native counterpart of the JS
 * recording logger. It copies every field on arrival, which is also the
 * assertion that a sink *must* copy: the pointers do not outlive the call.
 */
class Recorder {
public:
    static void callback(int level, const char* event, const mc_log_field_t* fields, int count,
                         void* userData) {
        auto* self = static_cast<Recorder*>(userData);
        Record r;
        r.level = level;
        r.event = event != nullptr ? event : "";
        for (int i = 0; i < count; ++i) {
            const mc_log_field_t& f = fields[i];
            std::string value;
            switch (f.type) {
                case MC_FIELD_STR: value = f.s != nullptr ? f.s : ""; break;
                case MC_FIELD_I64: value = std::to_string(f.i); break;
                case MC_FIELD_F64: value = std::to_string(f.d); break;
                case MC_FIELD_BOOL: value = f.i != 0 ? "true" : "false"; break;
                default: value = "?"; break;
            }
            r.fields.emplace_back(f.key != nullptr ? f.key : "", value);
        }
        std::lock_guard<std::mutex> lock(self->mutex_);
        self->records_.push_back(std::move(r));
    }

    std::vector<Record> records() const {
        std::lock_guard<std::mutex> lock(mutex_);
        return records_;
    }

    size_t count(const std::string& event) const {
        std::lock_guard<std::mutex> lock(mutex_);
        size_t n = 0;
        for (const auto& r : records_) {
            if (r.event == event) ++n;
        }
        return n;
    }

    bool find(const std::string& event, Record* out) const {
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& r : records_) {
            if (r.event == event) {
                if (out != nullptr) *out = r;
                return true;
            }
        }
        return false;
    }

    void clear() {
        std::lock_guard<std::mutex> lock(mutex_);
        records_.clear();
    }

private:
    mutable std::mutex mutex_;
    std::vector<Record> records_;
};

/** Restores the process-wide target, which is shared by every test. */
class ProcessSinkGuard {
public:
    explicit ProcessSinkGuard(Recorder& recorder) {
        mc_set_log_callback(&Recorder::callback, &recorder);
        mc_set_log_level(MC_LOG_TRACE);
    }
    ~ProcessSinkGuard() {
        mc_set_log_callback(nullptr, nullptr);
        mc_set_log_level(0);
    }
};

std::string tempDir(const std::string& name) {
    auto path = std::filesystem::temp_directory_path() / ("mc-logging-" + name);
    std::filesystem::remove_all(path);
    return path.string();
}

}  // namespace

// ── Redaction (design §9) ───────────────────────────────────────────────────

TEST(LoggingRedaction, SignedUrlsLoseTheirSignatureBeforeTheSink) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    log::Logger logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));

    MC_WARN(logger, MC_LOG_EVENT_DOWNLOAD_FAILED,
            log::str(MC_LOG_FIELD_URL,
                     "https://cdn.example.com/v/a.mp4?X-Amz-Signature=deadbeef&X-Amz-Expires=900"));

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_DOWNLOAD_FAILED, &r));
    // Enough left to know what was fetched, nothing left that authorises it.
    EXPECT_EQ(r.field("url"), "https://cdn.example.com/v/a.mp4?\xE2\x80\xA6");
    EXPECT_EQ(r.field("url").find("deadbeef"), std::string::npos);
}

TEST(LoggingRedaction, CredentialsInUserinfoGoToo) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    log::Logger logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));

    MC_WARN(logger, MC_LOG_EVENT_DOWNLOAD_FAILED,
            log::str(MC_LOG_FIELD_URL, "https://user:hunter2@cdn.example.com/v/a.mp4"));

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_DOWNLOAD_FAILED, &r));
    EXPECT_EQ(r.field("url"), "https://cdn.example.com/v/a.mp4");
}

TEST(LoggingRedaction, PlainUrlsAndNonUrlFieldsAreUntouched) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    log::Logger logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));

    // A cache key may legitimately contain '?' and is app-authored, so the
    // redactor must key off the field name rather than the content.
    MC_WARN(logger, MC_LOG_EVENT_DOWNLOAD_FAILED,
            log::str(MC_LOG_FIELD_URL, "https://cdn.example.com/v/a.mp4"),
            log::str(MC_LOG_FIELD_CACHE_KEY, "video?id=7"));

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_DOWNLOAD_FAILED, &r));
    EXPECT_EQ(r.field("url"), "https://cdn.example.com/v/a.mp4");
    EXPECT_EQ(r.field("cacheKey"), "video?id=7");
}

TEST(LoggingRedaction, ASignedUrlUsedAsACacheKeyIsRedactedToo) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    log::Logger logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));

    // The default cache key is the request URL, so the first signed request
    // would otherwise leak its signature in a field not called "url".
    MC_WARN(logger, MC_LOG_EVENT_DOWNLOAD_FAILED,
            log::str(MC_LOG_FIELD_CACHE_KEY,
                     "https://cdn.example.com/v/a.mp4?X-Amz-Signature=deadbeef"));

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_DOWNLOAD_FAILED, &r));
    EXPECT_EQ(r.field("cacheKey"), "https://cdn.example.com/v/a.mp4?\xE2\x80\xA6");
}

TEST(LoggingRedaction, CanBeTurnedOffForLocalDebugging) {
    Recorder recorder;
    log::LogTarget target;
    target.setSink(&Recorder::callback, &recorder);
    target.setLevel(MC_LOG_TRACE);
    target.setRedactUrls(false);
    log::Logger logger(std::shared_ptr<log::LogTarget>(&target, [](log::LogTarget*) {}));

    MC_WARN(logger, MC_LOG_EVENT_DOWNLOAD_FAILED,
            log::str(MC_LOG_FIELD_URL, "https://cdn.example.com/a.mp4?sig=abc"));

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_DOWNLOAD_FAILED, &r));
    EXPECT_EQ(r.field("url"), "https://cdn.example.com/a.mp4?sig=abc");
}

TEST(LoggingRedaction, IsOnByDefaultForACacheThatNeverAsked) {
    Recorder recorder;
    auto dir = tempDir("redaction-default");
    MediaCacheConfig cfg;
    cfg.basePath = dir;
    cfg.logLevel = MC_LOG_TRACE;
    cfg.logCallback = &Recorder::callback;
    cfg.logCallbackUserData = &recorder;
    MediaCache cache(cfg);

    // The property that matters is the default, not the toggle: nobody
    // configuring nothing should be able to leak a signature.
    EXPECT_TRUE(cache.logTarget()->redactUrls());
    std::filesystem::remove_all(dir);
}

// ── Levels ──────────────────────────────────────────────────────────────────

TEST(Logging, LevelNamesRoundTrip) {
    EXPECT_EQ(log::levelFromString("trace"), MC_LOG_TRACE);
    EXPECT_EQ(log::levelFromString("warn"), MC_LOG_WARN);
    EXPECT_EQ(log::levelFromString("silent"), MC_LOG_SILENT);
    EXPECT_STREQ(log::levelName(MC_LOG_ERROR), "error");
    // 0 rather than a default, so a typo is distinguishable from a choice.
    EXPECT_EQ(log::levelFromString("verbose"), 0);
    EXPECT_EQ(log::levelFromString(nullptr), 0);
}

TEST(Logging, NothingIsEmittedWithoutASink) {
    // The default for a library: a host that has not asked for logs gets none,
    // and pays nothing for the call sites either.
    log::LogTarget target;
    target.setLevel(MC_LOG_TRACE);
    EXPECT_FALSE(target.enabled(MC_LOG_ERROR));
}

TEST(Logging, BelowThresholdRecordsAreNotBuilt) {
    Recorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&Recorder::callback, &recorder);
    target->setLevel(MC_LOG_WARN);
    log::Logger logger(target);

    // The macro must not evaluate its arguments when the level is off - this is
    // the whole reason logging in a per-chunk loop is affordable.
    std::atomic<int> fieldsBuilt{0};
    const auto expensive = [&fieldsBuilt] {
        fieldsBuilt.fetch_add(1);
        return "computed";
    };
    MC_DEBUG(logger, MC_LOG_EVENT_CACHE_HIT, log::str(MC_LOG_FIELD_CACHE_KEY, expensive()));
    EXPECT_EQ(fieldsBuilt.load(), 0);
    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CACHE_HIT), 0u);

    MC_WARN(logger, MC_LOG_EVENT_CACHE_HIT, log::str(MC_LOG_FIELD_CACHE_KEY, expensive()));
    EXPECT_EQ(fieldsBuilt.load(), 1);
    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CACHE_HIT), 1u);
}

TEST(Logging, UnsetLevelInheritsTheProcessLevel) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);  // process level: trace

    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&Recorder::callback, &recorder);
    EXPECT_EQ(target->level(), 0);
    EXPECT_TRUE(target->enabled(MC_LOG_DEBUG));

    // Its own level, once set, wins over the process level in both directions.
    target->setLevel(MC_LOG_ERROR);
    EXPECT_FALSE(target->enabled(MC_LOG_DEBUG));
    target->setLevel(MC_LOG_SILENT);
    EXPECT_FALSE(target->enabled(MC_LOG_ERROR));
}

TEST(Logging, ProcessLevelDefaultsToWarn) {
    Recorder recorder;
    mc_set_log_callback(&Recorder::callback, &recorder);
    mc_set_log_level(0);
    EXPECT_EQ(mc_get_log_level(), MC_LOG_WARN);
    log::Logger process;
    MC_DEBUG(process, MC_LOG_EVENT_CACHE_HIT);
    MC_WARN(process, MC_LOG_EVENT_CACHE_MISS);
    mc_set_log_callback(nullptr, nullptr);

    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CACHE_HIT), 0u);
    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CACHE_MISS), 1u);
}

// ── Fields ──────────────────────────────────────────────────────────────────

TEST(Logging, FieldsArriveTypedAndOptionalOnesAreDropped) {
    Recorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&Recorder::callback, &recorder);
    target->setLevel(MC_LOG_TRACE);
    log::Logger logger(target);

    const std::string empty;
    MC_INFO(logger, MC_LOG_EVENT_CACHE_STORED, log::str(MC_LOG_FIELD_CACHE_KEY, "abc"),
            log::i64(MC_LOG_FIELD_BYTES, 4096), log::f64(MC_LOG_FIELD_POSITION_MS, 12.5),
            // No vocabulary field is a bool yet, but the type crosses the ABI
            // and every binding decodes it, so it is covered here.
            log::boolean("testFlag", true),
            // Absent context drops out instead of arriving as "" or 0, so a
            // reader can tell "not applicable" from "zero".
            log::str(MC_LOG_FIELD_URL, empty), log::none());

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_CACHE_STORED, &r));
    EXPECT_EQ(r.level, MC_LOG_INFO);
    EXPECT_EQ(r.field(MC_LOG_FIELD_CACHE_KEY), "abc");
    EXPECT_EQ(r.field(MC_LOG_FIELD_BYTES), "4096");
    EXPECT_EQ(r.field(MC_LOG_FIELD_POSITION_MS).substr(0, 5), "12.50");
    EXPECT_EQ(r.field("testFlag"), "true");
    EXPECT_FALSE(r.has(MC_LOG_FIELD_URL));
    // Every record says which thread produced it; interleaved worker output is
    // unreadable otherwise.
    EXPECT_FALSE(r.field(MC_LOG_FIELD_THREAD).empty());
}

TEST(Logging, ChildContextIsOwnedAndOnEveryRecord) {
    Recorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&Recorder::callback, &recorder);
    target->setLevel(MC_LOG_TRACE);

    log::Logger logger;
    {
        // The bound string goes out of scope before the record is emitted: a
        // child must own its context, since it outlives the call that made it.
        std::string cacheId = "thumbnails";
        logger = log::Logger(target).child({log::str(MC_LOG_FIELD_CACHE_ID, cacheId)});
        cacheId = "overwritten";
    }
    MC_WARN(logger, MC_LOG_EVENT_CACHE_MISS);

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_CACHE_MISS, &r));
    EXPECT_EQ(r.field(MC_LOG_FIELD_CACHE_ID), "thumbnails");
}

TEST(Logging, ASinkThatThrowsDoesNotTakeTheCallerWithIt) {
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(
        [](int, const char*, const mc_log_field_t*, int, void*) { throw std::runtime_error("bad sink"); },
        nullptr);
    target->setLevel(MC_LOG_TRACE);
    log::Logger logger(target);

    // A host logger that throws must not take down the download worker that
    // happened to log with it.
    EXPECT_NO_THROW(MC_ERROR(logger, MC_LOG_EVENT_DOWNLOAD_FAILED));
    EXPECT_EQ(target->sinkThrowCount(), 1);
}

TEST(Logging, RecordsFromManyThreadsAllArrive) {
    Recorder recorder;
    auto target = std::make_shared<log::LogTarget>();
    target->setSink(&Recorder::callback, &recorder);
    target->setLevel(MC_LOG_TRACE);
    log::Logger logger(target);

    std::vector<std::thread> threads;
    for (int t = 0; t < 8; ++t) {
        threads.emplace_back([&logger] {
            for (int i = 0; i < 50; ++i) {
                MC_TRACE(logger, MC_LOG_EVENT_CACHE_HIT, log::i64(MC_LOG_FIELD_BYTES, i));
            }
        });
    }
    for (auto& th : threads) th.join();

    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CACHE_HIT), 400u);
}

// ── Cache instances ─────────────────────────────────────────────────────────

TEST(Logging, LifecycleRecordsCarryTheInstanceIdentity) {
    Recorder recorder;
    MediaCacheConfig config;
    config.basePath = tempDir("lifecycle");
    config.maxSizeBytes = 1024 * 1024;
    config.logLevel = MC_LOG_INFO;
    config.logCallback = &Recorder::callback;
    config.logCallbackUserData = &recorder;
    config.name = "posters";

    {
        MediaCache cache(config);
        Record created;
        ASSERT_TRUE(recorder.find(MC_LOG_EVENT_LIFECYCLE_CREATED, &created));
        EXPECT_EQ(created.field(MC_LOG_FIELD_CACHE_ID), "posters");
        EXPECT_EQ(created.field(MC_LOG_FIELD_BASE_PATH), config.basePath);
        EXPECT_EQ(created.field(MC_LOG_FIELD_MAX_SIZE_BYTES), "1048576");
        EXPECT_EQ(recorder.count(MC_LOG_EVENT_LIFECYCLE_DESTROYED), 0u);
    }

    Record destroyed;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_LIFECYCLE_DESTROYED, &destroyed));
    EXPECT_EQ(destroyed.field(MC_LOG_FIELD_CACHE_ID), "posters");
    EXPECT_TRUE(destroyed.has(MC_LOG_FIELD_DURATION_MS));
    std::filesystem::remove_all(config.basePath);
}

TEST(Logging, UnnamedCachesAreStillDistinguishable) {
    Recorder recorder;
    MediaCacheConfig config;
    config.basePath = tempDir("unnamed-a");
    config.logLevel = MC_LOG_INFO;
    config.logCallback = &Recorder::callback;
    config.logCallbackUserData = &recorder;

    MediaCacheConfig second = config;
    second.basePath = tempDir("unnamed-b");

    MediaCache first(config);
    MediaCache other(second);

    auto records = recorder.records();
    std::vector<std::string> ids;
    for (const auto& r : records) {
        if (r.event == MC_LOG_EVENT_LIFECYCLE_CREATED) ids.push_back(r.field(MC_LOG_FIELD_CACHE_ID));
    }
    ASSERT_EQ(ids.size(), 2u);
    EXPECT_FALSE(ids[0].empty());
    EXPECT_NE(ids[0], ids[1]);
    std::filesystem::remove_all(config.basePath);
    std::filesystem::remove_all(second.basePath);
}

TEST(Logging, TwoCachesCanLogAtDifferentLevels) {
    // The defect this design replaced: one cache's verbosity used to be a
    // process-wide switch, so a debug thumbnail cache made the video cache
    // verbose too.
    Recorder loud;
    Recorder quiet;

    MediaCacheConfig loudConfig;
    loudConfig.basePath = tempDir("loud");
    loudConfig.logLevel = MC_LOG_TRACE;
    loudConfig.logCallback = &Recorder::callback;
    loudConfig.logCallbackUserData = &loud;
    loudConfig.name = "loud";

    MediaCacheConfig quietConfig = loudConfig;
    quietConfig.basePath = tempDir("quiet");
    quietConfig.logLevel = MC_LOG_ERROR;
    quietConfig.logCallbackUserData = &quiet;
    quietConfig.name = "quiet";

    {
        MediaCache a(loudConfig);
        MediaCache b(quietConfig);
    }

    EXPECT_EQ(loud.count(MC_LOG_EVENT_LIFECYCLE_CREATED), 1u);
    EXPECT_EQ(quiet.count(MC_LOG_EVENT_LIFECYCLE_CREATED), 0u);
    std::filesystem::remove_all(loudConfig.basePath);
    std::filesystem::remove_all(quietConfig.basePath);
}

TEST(Logging, PerCacheSinkAndLevelAreChangeableAtRuntime) {
    Recorder recorder;
    mc_config_t c{};
    std::string basePath = tempDir("runtime");
    c.base_path = basePath.c_str();
    c.ttl = MC_TTL_UNSET;
    mc_cache_t cache = mc_create(&c);
    ASSERT_NE(cache, nullptr);

    // Registered after construction, so the lifecycle record is already gone -
    // which is exactly why the process-wide sink exists.
    mc_set_cache_log_callback(cache, &Recorder::callback, &recorder);
    mc_set_cache_log_level(cache, MC_LOG_INFO);
    mc_destroy(cache);

    EXPECT_EQ(recorder.count(MC_LOG_EVENT_LIFECYCLE_CREATED), 0u);
    EXPECT_EQ(recorder.count(MC_LOG_EVENT_LIFECYCLE_DESTROYED), 1u);
    std::filesystem::remove_all(basePath);
}

TEST(Logging, CacheRecordsFallBackToTheProcessSink) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);

    MediaCacheConfig config;
    config.basePath = tempDir("fallback");
    // No per-cache callback: a host that registered once, globally, still sees
    // everything.
    { MediaCache cache(config); }

    EXPECT_EQ(recorder.count(MC_LOG_EVENT_LIFECYCLE_CREATED), 1u);
    std::filesystem::remove_all(config.basePath);
}

TEST(Logging, ConfigLevelIsParsedFromTheHostJson) {
    MediaCacheConfig config;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"logLevel":"trace","name":"posters"})", config,
                                          nullptr));
    EXPECT_EQ(config.logLevel, MC_LOG_TRACE);
    EXPECT_EQ(config.name, "posters");
}

TEST(Logging, AnUnrecognisedLevelIsReportedRatherThanGuessed) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);

    MediaCacheConfig config;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"logLevel":"verbose"})", config, nullptr));
    // Left unset rather than guessed: silently defaulting a typo is how someone
    // ends up believing they enabled logging.
    EXPECT_EQ(config.logLevel, 0);

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_CONFIG_OPTION_DOWNGRADED, &r));
    EXPECT_EQ(r.field(MC_LOG_FIELD_FIELD), "logLevel");
    EXPECT_EQ(r.field(MC_LOG_FIELD_MESSAGE), "verbose");
}

TEST(Logging, AnUnknownConfigKeyIsReportedOnce) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);

    MediaCacheConfig config;
    ASSERT_TRUE(parseMediaCacheConfigJson(R"({"defaultTTL":60,"maxSizeBytes":4096})", config,
                                          nullptr));
    // The renamed key is not read under its old name.
    EXPECT_EQ(config.ttl, kTtlUnset);

    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CONFIG_UNKNOWN_KEY), 1u);
    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_CONFIG_UNKNOWN_KEY, &r));
    EXPECT_EQ(r.field(MC_LOG_FIELD_FIELD), "defaultTTL");
}

TEST(Logging, KeysTheBridgesForwardAreNotReportedAsUnknown) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);

    MediaCacheConfig config;
    ASSERT_TRUE(parseMediaCacheConfigJson(
        R"({"name":"posters","location":"cache","forwardLogs":true,"forwardTrace":false,)"
        R"("logStreamId":3,"cookies":"none","configIgnoreServerHeaders":true,)"
        R"("strategy":"network-first","ttl":60,"naming":"uuid","timeouts":{"stallMs":100}})",
        config, nullptr));
    EXPECT_EQ(recorder.count(MC_LOG_EVENT_CONFIG_UNKNOWN_KEY), 0u);
}

// ── ABI boundary ────────────────────────────────────────────────────────────

TEST(Boundary, RejectedConfigSaysWhy) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);

    mc_config_t c{};
    std::string basePath = tempDir("rejected");
    c.base_path = basePath.c_str();
    c.ttl = MC_TTL_UNSET;
    // An adapter type no factory is registered for: the core throws, and this
    // used to surface as a bare NULL with no explanation (design doc D3).
    c.storage_adapter_type = "not-a-real-adapter";

    EXPECT_EQ(mc_create(&c), nullptr);
    EXPECT_NE(std::string(mc_last_error()).find("not-a-real-adapter"), std::string::npos);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_BRIDGE_ERROR);

    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_LIFECYCLE_CONFIG_REJECTED, &r));
    EXPECT_EQ(r.field(MC_LOG_FIELD_REASON), "construction-threw");
    EXPECT_NE(r.field(MC_LOG_FIELD_ERROR).find("not-a-real-adapter"), std::string::npos);
}

TEST(Boundary, NullConfigIsMisuseNotACrash) {
    EXPECT_EQ(mc_create(nullptr), nullptr);
    EXPECT_STREQ(mc_last_error_code(), MC_ERROR_CONFIG_ERROR);
}

TEST(Boundary, LastErrorIsClearedBySucceedingCalls) {
    mc_config_t bad{};
    bad.base_path = "";
    bad.storage_adapter_type = "not-a-real-adapter";
    EXPECT_EQ(mc_create(&bad), nullptr);
    ASSERT_FALSE(std::string(mc_last_error()).empty());

    mc_config_t good{};
    std::string basePath = tempDir("cleared");
    good.base_path = basePath.c_str();
    good.ttl = MC_TTL_UNSET;
    mc_cache_t cache = mc_create(&good);
    ASSERT_NE(cache, nullptr);
    // Otherwise a host that checks mc_last_error after a *successful* call
    // reads a failure from minutes ago.
    EXPECT_STREQ(mc_last_error(), "");
    EXPECT_STREQ(mc_last_error_code(), "");

    mc_destroy(cache);
    std::filesystem::remove_all(basePath);
}

TEST(Boundary, LastErrorIsPerThread) {
    mc_config_t bad{};
    bad.storage_adapter_type = "not-a-real-adapter";
    EXPECT_EQ(mc_create(&bad), nullptr);
    ASSERT_FALSE(std::string(mc_last_error()).empty());

    std::string otherThreadError = "unset";
    std::thread([&otherThreadError] { otherThreadError = mc_last_error(); }).join();
    // Two threads failing at once must not overwrite each other's explanation.
    EXPECT_EQ(otherThreadError, "");
    EXPECT_FALSE(std::string(mc_last_error()).empty());
}

TEST(Boundary, NullHandlesAreToleratedRatherThanCrashing) {
    // Hosts do pass freed or never-created handles, usually during teardown.
    EXPECT_NO_THROW(mc_destroy(nullptr));
    EXPECT_NO_THROW(mc_set_cache_log_level(nullptr, MC_LOG_TRACE));
    EXPECT_NO_THROW(mc_set_cache_log_callback(nullptr, nullptr, nullptr));
    EXPECT_EQ(mc_has(nullptr, "key"), 0);
    EXPECT_EQ(mc_entry_count(nullptr), -1);
}

TEST(Boundary, FailureIsAlsoALogRecord) {
    Recorder recorder;
    ProcessSinkGuard guard(recorder);

    mc_config_t c{};
    c.storage_adapter_type = "not-a-real-adapter";
    EXPECT_EQ(mc_create(&c), nullptr);

    // mc_create has its own event; everything else reports bridge.call_failed
    // with the function that failed, so a host need not poll mc_last_error at
    // every call site.
    Record r;
    ASSERT_TRUE(recorder.find(MC_LOG_EVENT_BRIDGE_CALL_FAILED, &r));
    EXPECT_EQ(r.field(MC_LOG_FIELD_METHOD), "mc_create");
    EXPECT_FALSE(r.field(MC_LOG_FIELD_ERROR).empty());
}
