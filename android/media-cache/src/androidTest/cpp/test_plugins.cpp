// C++ plugin fixtures for the Kotlin instrumented suite, plus a JNI probe the
// tests read hook counters through.
//
// Why this file exists at all: a plugin's hooks run in C++ and never cross the
// bridge, which is the point of the design - so the only way to prove that a
// plugin named from Kotlin actually runs is to have a real one in the process
// and ask it afterwards. Until this existed, `CachePluginTest.kt` asserted
// that a config data class holds the values it was given and nothing more,
// while Swift had `TestCachePlugins.mm` doing exactly this.
//
// Why it is compiled into `mediacache_jni` rather than a separate .so: the
// factory registry is a static in libmediacache, and libmediacache is compiled
// *into* that target, so a second library would recompile the sources and
// register into its own copy of the registry where the cache cannot see it.
// (The demo apps get away with a separate `libtester_plugins.so` because they
// link the prefab `media-cache::mediacache_jni` instead of rebuilding it.)
// Gated behind `-DMEDIACACHE_TEST_PLUGINS=ON`, which only the debug variant
// passes, so none of this reaches the published release AAR.

#include <jni.h>

#include <atomic>
#include <cstdint>
#include <fstream>
#include <memory>
#include <string>
#include <vector>

#include <mediacache/cache_plugin.h>
#include <mediacache/eviction_policy.h>  // ScalarConfig helpers

namespace {

// One atomic per hook: hooks fire on the engine's download thread while the
// test reads from the instrumentation thread.
struct Counters {
    std::atomic<int> requestWillStart{0};
    std::atomic<int> cacheKeyWillResolve{0};
    std::atomic<int> cacheWillRead{0};
    std::atomic<int> cacheWillWrite{0};
    std::atomic<int> cacheWillEvict{0};
};

Counters& counters() {
    static Counters c;
    return c;
}

/** Counts every hook, changes nothing, vetoes nothing. */
class HookCounterPlugin final : public mediacache::CachePlugin {
public:
    std::string name() const override { return "test-hook-counter"; }

    void requestWillStart(const mediacache::PluginContext&) override {
        counters().requestWillStart.fetch_add(1, std::memory_order_relaxed);
    }

    std::string cacheKeyWillResolve(const mediacache::PluginContext&,
                                    const std::string& cacheKey) override {
        counters().cacheKeyWillResolve.fetch_add(1, std::memory_order_relaxed);
        return cacheKey;
    }

    void cacheWillRead(const mediacache::PluginContext&,
                       const std::string&) override {
        counters().cacheWillRead.fetch_add(1, std::memory_order_relaxed);
    }

    void cacheWillWrite(const mediacache::PluginContext&,
                        const std::string&) override {
        counters().cacheWillWrite.fetch_add(1, std::memory_order_relaxed);
    }

    bool cacheWillEvict(const mediacache::PluginContext&,
                        const std::string&) override {
        counters().cacheWillEvict.fetch_add(1, std::memory_order_relaxed);
        return true;
    }
};

/**
 * XOR the file in both directions. Self-inverse, so the caller sees plaintext
 * while the bytes on disk are not - which is what the test reads back to prove
 * the `key` scalar survived the trip from a Kotlin `Map<String, Any>`.
 */
class XorPlugin final : public mediacache::CachePlugin {
public:
    explicit XorPlugin(uint8_t key) : key_(key) {}

    std::string name() const override { return "test-xor"; }

    void cacheWillWrite(const mediacache::PluginContext&,
                        const std::string& filePath) override {
        xorFileInPlace(filePath);
    }

    void cacheWillRead(const mediacache::PluginContext&,
                       const std::string& filePath) override {
        xorFileInPlace(filePath);
    }

private:
    void xorFileInPlace(const std::string& path) const {
        std::fstream f(path, std::ios::in | std::ios::out | std::ios::binary);
        if (!f.is_open()) return;
        std::vector<char> buf((std::istreambuf_iterator<char>(f)),
                              std::istreambuf_iterator<char>());
        for (auto& b : buf) b = static_cast<char>(static_cast<uint8_t>(b) ^ key_);
        f.clear();
        f.seekp(0);
        f.write(buf.data(), static_cast<std::streamsize>(buf.size()));
    }

    uint8_t key_;
};

/** Namespaces every key, so the entry is only findable under the new one. */
class KeyPrefixPlugin final : public mediacache::CachePlugin {
public:
    explicit KeyPrefixPlugin(std::string prefix) : prefix_(std::move(prefix)) {}

    std::string name() const override { return "test-key-prefix"; }

    std::string cacheKeyWillResolve(const mediacache::PluginContext&,
                                    const std::string& cacheKey) override {
        return prefix_ + cacheKey;
    }

private:
    std::string prefix_;
};

/** Vetoes eviction of keys under a prefix - the "pin this" case. */
class EvictVetoPlugin final : public mediacache::CachePlugin {
public:
    explicit EvictVetoPlugin(std::string protectedPrefix)
        : protectedPrefix_(std::move(protectedPrefix)) {}

    std::string name() const override { return "test-evict-veto"; }

    bool cacheWillEvict(const mediacache::PluginContext&,
                        const std::string& cacheKey) override {
        if (protectedPrefix_.empty()) return true;
        return cacheKey.compare(0, protectedPrefix_.size(), protectedPrefix_) != 0;
    }

private:
    std::string protectedPrefix_;
};

std::atomic<bool> g_loaded{false};

// Runs at dlopen, i.e. before any Kotlin code can construct a cache.
__attribute__((constructor))
void registerTestPlugins() {
    mediacache::registerCachePluginFactory(
        "test-hook-counter",
        [](const mediacache::ScalarConfig&)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<HookCounterPlugin>();
        });

    mediacache::registerCachePluginFactory(
        "test-xor",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<XorPlugin>(
                static_cast<uint8_t>(mediacache::configInt(cfg, "key", 0x42)));
        });

    mediacache::registerCachePluginFactory(
        "test-key-prefix",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<KeyPrefixPlugin>(
                mediacache::configString(cfg, "prefix", "t/"));
        });

    mediacache::registerCachePluginFactory(
        "test-evict-veto",
        [](const mediacache::ScalarConfig& cfg)
            -> std::shared_ptr<mediacache::CachePlugin> {
            return std::make_shared<EvictVetoPlugin>(
                mediacache::configString(cfg, "protectedPrefix", "pinned/"));
        });

    g_loaded.store(true, std::memory_order_release);
}

}  // namespace

// ── JNI probe (dev.mediacache.TestCachePluginProbe, androidTest only) ───────

extern "C" JNIEXPORT jboolean JNICALL
Java_dev_mediacache_TestCachePluginProbe_nativeFixturesLoaded(JNIEnv*, jobject) {
    return g_loaded.load(std::memory_order_acquire) ? JNI_TRUE : JNI_FALSE;
}

extern "C" JNIEXPORT jint JNICALL
Java_dev_mediacache_TestCachePluginProbe_nativeGetCounter(JNIEnv* env, jobject,
                                                          jstring hook) {
    if (!hook) return 0;
    const char* raw = env->GetStringUTFChars(hook, nullptr);
    const std::string name(raw ? raw : "");
    if (raw) env->ReleaseStringUTFChars(hook, raw);

    auto& c = counters();
    if (name == "requestWillStart") return c.requestWillStart.load(std::memory_order_relaxed);
    if (name == "cacheKeyWillResolve") return c.cacheKeyWillResolve.load(std::memory_order_relaxed);
    if (name == "cacheWillRead") return c.cacheWillRead.load(std::memory_order_relaxed);
    if (name == "cacheWillWrite") return c.cacheWillWrite.load(std::memory_order_relaxed);
    if (name == "cacheWillEvict") return c.cacheWillEvict.load(std::memory_order_relaxed);
    return 0;
}

extern "C" JNIEXPORT void JNICALL
Java_dev_mediacache_TestCachePluginProbe_nativeReset(JNIEnv*, jobject) {
    auto& c = counters();
    c.requestWillStart.store(0, std::memory_order_relaxed);
    c.cacheKeyWillResolve.store(0, std::memory_order_relaxed);
    c.cacheWillRead.store(0, std::memory_order_relaxed);
    c.cacheWillWrite.store(0, std::memory_order_relaxed);
    c.cacheWillEvict.store(0, std::memory_order_relaxed);
}
