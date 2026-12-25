#include <jni.h>
#include <mediacache/media_cache.h>
#include <mediacache/eviction_policy.h>
#include <mediacache/cache_plugin.h>
#include <mediacache/cache_strategy.h>
#include <mediacache/scalar_config.h>
#include <mediacache/strategy_types.h>
#include <mediacache/tee_buffer.h>
#include <mediacache/streaming_session.h>
#include <mediacache/event_emitter.h>
#include <mediacache/retry_policy.h>
#include <mediacache/retry_policy_json.h>
#include <mediacache/negative_cache_json.h>
#include <mediacache/config_json.h>
#include <mediacache/handle_registry.h>
#include "platform_http_okhttp.h"
#include "jni_throwable.h"
#include <nlohmann/json.hpp>
#include <string>
#include <vector>
#include <memory>
#include <mutex>
#include <functional>
#include <unordered_map>
#include <optional>
#include <chrono>
#include <android/log.h>

#define LOG_TAG "MediaCacheJNI"
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

static JavaVM* g_jvm = nullptr;

using json = nlohmann::json;

static std::string jstringToString(JNIEnv* env, jstring str) {
    if (!str) return "";
    const char* chars = env->GetStringUTFChars(str, nullptr);
    std::string result(chars);
    env->ReleaseStringUTFChars(str, chars);
    return result;
}

static mediacache::MediaCache* toCache(jlong ptr) {
    return reinterpret_cast<mediacache::MediaCache*>(ptr);
}

/// A null or empty type leaves `opts.strategy` unset.
static void strategyFromJni(JNIEnv* env, jstring type, jstring configJson,
                            mediacache::GetOptions& opts) {
    if (type) opts.strategy = jstringToString(env, type);
    if (configJson) {
        auto js = jstringToString(env, configJson);
        if (!js.empty()) opts.strategyConfig = mediacache::scalarConfigFromJson(js);
    }
}

/// Kotlin passes 0 for "inherit the cache-level value".
static mediacache::TransportTimeouts timeoutsFromJni(jlong connectMs, jlong stallMs) {
    mediacache::TransportTimeouts t;
    if (connectMs > 0) t.connectMs = connectMs;
    if (stallMs > 0) t.stallMs = stallMs;
    return t;
}

/// Kotlin passes video shapes as their wire strings, with null/"" meaning "the
/// caller did not choose" - which the core must be able to tell apart from an
/// explicit "whole".
static std::optional<mediacache::VideoShape> videoShapeFromWire(const std::string& s) {
    if (s == "whole") return mediacache::VideoShape::Whole;
    if (s == "chunk") return mediacache::VideoShape::Chunk;
    return std::nullopt;
}

// Forward declaration: defined later in this file.
static mediacache::SignedUrlResult callJavaResolver(JavaVM* jvm, jobject resolver,
                                                    const std::string& cacheKey);

// ─── Logging bridge ──────────────────────────────────────────────────────────
//
// Records are produced on whichever native thread did the work - download
// workers, the index flusher, eviction, sync, detached prefetch threads - and
// have to reach a Kotlin object. Two things make that affordable: the level
// gate lives in C++ (so a disabled record costs one atomic read and never gets
// here), and each thread attaches to the JVM once rather than once per record.

namespace {

/**
 * Attaches the calling thread to the JVM on first use and detaches when the
 * thread exits.
 *
 * Attach/detach per record would dominate the cost of logging on a download
 * worker that emits per chunk. Detaching in the thread_local destructor is what
 * keeps that safe: a native thread that is never joined still releases its JNI
 * environment when it ends.
 */
class JniThreadEnv {
public:
    ~JniThreadEnv() {
        if (attached_ && g_jvm != nullptr) g_jvm->DetachCurrentThread();
    }

    JNIEnv* get() {
        if (g_jvm == nullptr) return nullptr;
        if (env_ != nullptr) return env_;
        if (g_jvm->GetEnv(reinterpret_cast<void**>(&env_), JNI_VERSION_1_6) == JNI_EDETACHED) {
            if (g_jvm->AttachCurrentThread(&env_, nullptr) != JNI_OK) {
                env_ = nullptr;
                return nullptr;
            }
            attached_ = true;
        }
        return env_;
    }

private:
    JNIEnv* env_ = nullptr;
    bool attached_ = false;
};

/**
 * Everything the sink needs, owned per cache and freed with it. The class and
 * method ids are resolved once at registration - looking them up per record
 * would be several JNI calls before any work happens.
 */
struct LogBridge {
    jobject callback = nullptr;   // global ref to the Kotlin MediaCacheLogger
    jmethodID logMethod = nullptr;
    jclass hashMapClass = nullptr;  // global ref
    jmethodID hashMapInit = nullptr;
    jmethodID hashMapPut = nullptr;
    jclass longClass = nullptr;   // global refs, for boxing typed fields
    jmethodID longValueOf = nullptr;
    jclass doubleClass = nullptr;
    jmethodID doubleValueOf = nullptr;
    jclass booleanClass = nullptr;
    jmethodID booleanValueOf = nullptr;
    bool forwardTrace = false;

    void release(JNIEnv* env) {
        if (callback != nullptr) env->DeleteGlobalRef(callback);
        if (hashMapClass != nullptr) env->DeleteGlobalRef(hashMapClass);
        if (longClass != nullptr) env->DeleteGlobalRef(longClass);
        if (doubleClass != nullptr) env->DeleteGlobalRef(doubleClass);
        if (booleanClass != nullptr) env->DeleteGlobalRef(booleanClass);
    }
};

std::mutex g_logBridgesMutex;
std::unordered_map<jlong, std::unique_ptr<LogBridge>> g_logBridges;

/** Maps a native level onto logcat's priorities for the no-host-sink case. */
int androidPriority(int level) {
    if (level >= MC_LOG_ERROR) return ANDROID_LOG_ERROR;
    if (level >= MC_LOG_WARN) return ANDROID_LOG_WARN;
    if (level >= MC_LOG_INFO) return ANDROID_LOG_INFO;
    if (level >= MC_LOG_DEBUG) return ANDROID_LOG_DEBUG;
    return ANDROID_LOG_VERBOSE;
}

/**
 * The default destination when the host installs no logger: straight to logcat
 * from the emitting thread, with no JVM involvement at all. This is also the
 * right default for a native-only consumer, and it costs no bridge traffic.
 */
void logcatSink(int level, const char* event, const mc_log_field_t* fields, int count, void*) {
    std::string line = event != nullptr ? event : "";
    for (int i = 0; i < count; ++i) {
        const mc_log_field_t& f = fields[i];
        line += ' ';
        line += f.key != nullptr ? f.key : "?";
        line += '=';
        switch (f.type) {
            case MC_FIELD_STR: line += f.s != nullptr ? f.s : ""; break;
            case MC_FIELD_I64: line += std::to_string(f.i); break;
            case MC_FIELD_F64: line += std::to_string(f.d); break;
            case MC_FIELD_BOOL: line += f.i != 0 ? "true" : "false"; break;
            default: break;
        }
    }
    __android_log_print(androidPriority(level), "MediaCache", "%s", line.c_str());
}

/**
 * Forwards one record to the Kotlin logger as a `Map<String, Any?>`.
 *
 * Called on arbitrary native threads, so the Kotlin sink must be thread-safe -
 * documented on `MediaCacheLogger`. A sink that throws is reported and
 * swallowed rather than left as a pending exception, which would explode at the
 * next JNI call on this thread, arbitrarily far from the logger that caused it.
 */
void kotlinSink(int level, const char* event, const mc_log_field_t* fields, int count,
                void* userData) {
    auto* bridge = static_cast<LogBridge*>(userData);
    if (bridge == nullptr || bridge->callback == nullptr) return;

    // Trace is per-chunk: thousands per second across concurrent downloads, and
    // every one of them a JNI call plus a HashMap. It stays in logcat unless
    // somebody deliberately asked for it.
    if (level <= MC_LOG_TRACE && !bridge->forwardTrace) {
        logcatSink(level, event, fields, count, nullptr);
        return;
    }

    static thread_local JniThreadEnv threadEnv;
    JNIEnv* env = threadEnv.get();
    if (env == nullptr) return;

    jobject map = env->NewObject(bridge->hashMapClass, bridge->hashMapInit);
    if (map == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        return;
    }

    for (int i = 0; i < count; ++i) {
        const mc_log_field_t& f = fields[i];
        if (f.key == nullptr) continue;
        jobject value = nullptr;
        switch (f.type) {
            case MC_FIELD_STR:
                if (f.s != nullptr) value = env->NewStringUTF(f.s);
                break;
            case MC_FIELD_I64:
                value = env->CallStaticObjectMethod(bridge->longClass, bridge->longValueOf,
                                                    static_cast<jlong>(f.i));
                break;
            case MC_FIELD_F64:
                value = env->CallStaticObjectMethod(bridge->doubleClass, bridge->doubleValueOf,
                                                    static_cast<jdouble>(f.d));
                break;
            case MC_FIELD_BOOL:
                value = env->CallStaticObjectMethod(bridge->booleanClass, bridge->booleanValueOf,
                                                    static_cast<jboolean>(f.i != 0));
                break;
            default: break;
        }
        if (value == nullptr) continue;
        jstring key = env->NewStringUTF(f.key);
        jobject previous = env->CallObjectMethod(map, bridge->hashMapPut, key, value);
        if (previous != nullptr) env->DeleteLocalRef(previous);
        env->DeleteLocalRef(key);
        env->DeleteLocalRef(value);
    }

    jstring jEvent = env->NewStringUTF(event != nullptr ? event : "");
    env->CallVoidMethod(bridge->callback, bridge->logMethod, level, jEvent, map);
    if (env->ExceptionCheck()) {
        // Nowhere to report this but logcat - the thing that would report it is
        // the sink that just threw.
        env->ExceptionDescribe();
        env->ExceptionClear();
        __android_log_print(ANDROID_LOG_WARN, "MediaCache",
                            "logger threw while handling %s", event != nullptr ? event : "?");
    }
    env->DeleteLocalRef(jEvent);
    env->DeleteLocalRef(map);
}

/**
 * Reports a Kotlin listener that threw, rather than dropping what it said.
 *
 * The throw still has to be contained - a listener must not abort the emit loop
 * or leave an exception pending for the next JNI call on this thread - but
 * containment and silence are different things. A listener that throws on every
 * event otherwise looks exactly like a cache that never emits any.
 */
void reportListenerThrew(JNIEnv* env, mediacache::MediaCache* cache, int eventType) {
    const std::string detail = mediacache::jni::takePendingException(env);
    if (detail.empty() || cache == nullptr) return;
    const auto log = cache->logger();
    MC_ERROR(log, MC_LOG_EVENT_LISTENER_THREW,
             mediacache::log::str(MC_LOG_FIELD_EVENT,
                                  mediacache::eventTypeName(
                                      static_cast<mediacache::EventType>(eventType))),
             mediacache::log::str(MC_LOG_FIELD_ERROR, detail.c_str()));
}

/** Resolves the ids the sink needs, or returns null if the JVM disagrees. */
std::unique_ptr<LogBridge> makeLogBridge(JNIEnv* env, jobject callback, bool forwardTrace) {
    auto bridge = std::make_unique<LogBridge>();
    bridge->forwardTrace = forwardTrace;

    jclass callbackClass = env->GetObjectClass(callback);
    bridge->logMethod =
        env->GetMethodID(callbackClass, "onLog", "(ILjava/lang/String;Ljava/util/Map;)V");
    env->DeleteLocalRef(callbackClass);
    if (bridge->logMethod == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        return nullptr;
    }

    auto globalClass = [&](const char* name) -> jclass {
        jclass local = env->FindClass(name);
        if (local == nullptr) return nullptr;
        auto global = static_cast<jclass>(env->NewGlobalRef(local));
        env->DeleteLocalRef(local);
        return global;
    };
    bridge->hashMapClass = globalClass("java/util/HashMap");
    bridge->longClass = globalClass("java/lang/Long");
    bridge->doubleClass = globalClass("java/lang/Double");
    bridge->booleanClass = globalClass("java/lang/Boolean");
    if (bridge->hashMapClass == nullptr || bridge->longClass == nullptr ||
        bridge->doubleClass == nullptr || bridge->booleanClass == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        bridge->release(env);
        return nullptr;
    }

    bridge->hashMapInit = env->GetMethodID(bridge->hashMapClass, "<init>", "()V");
    bridge->hashMapPut = env->GetMethodID(bridge->hashMapClass, "put",
                                          "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;");
    bridge->longValueOf =
        env->GetStaticMethodID(bridge->longClass, "valueOf", "(J)Ljava/lang/Long;");
    bridge->doubleValueOf =
        env->GetStaticMethodID(bridge->doubleClass, "valueOf", "(D)Ljava/lang/Double;");
    bridge->booleanValueOf =
        env->GetStaticMethodID(bridge->booleanClass, "valueOf", "(Z)Ljava/lang/Boolean;");
    if (bridge->hashMapInit == nullptr || bridge->hashMapPut == nullptr ||
        bridge->longValueOf == nullptr || bridge->doubleValueOf == nullptr ||
        bridge->booleanValueOf == nullptr) {
        if (env->ExceptionCheck()) env->ExceptionClear();
        bridge->release(env);
        return nullptr;
    }

    bridge->callback = env->NewGlobalRef(callback);
    return bridge;
}

}  // namespace

extern "C" {

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createCacheFromJson(
        JNIEnv* env, jobject, jstring configJson, jobject httpExecutor,
        jlong connectivityPtr, jlong customEvictionPolicyPtr,
        jlongArray cachePluginPtrs, jobject configResolver, jobject logCallback,
        jboolean forwardTrace) {
    JavaVM* jvm = nullptr;
    env->GetJavaVM(&jvm);
    // The sink has to exist before the cache does, or the records explaining a
    // rejected config have nowhere to go - which is exactly the case where
    // somebody needs them.
    if (g_jvm == nullptr) g_jvm = jvm;

    // Single shared parser (iOS/Android parity) fills all plain-data + factory
    // fields. The Kotlin bridge serialises its CacheConfig to this JSON; the
    // platform/in-process concerns below are injected afterwards because they
    // can't be expressed as JSON (a live HTTP client, a connectivity observer
    // pointer, in-process eviction/plugin objects, and a JS resolver callback).
    mediacache::MediaCacheConfig config;
    {
        std::string js = jstringToString(env, configJson);
        std::string err;
        if (!mediacache::parseMediaCacheConfigJson(js, config, &err)) {
            LOGE("createCacheFromJson: invalid config JSON: %s", err.c_str());
            return 0;
        }
    }

    // Platform HTTP (OkHttp) - always native, never crosses as JSON.
    config.http = std::shared_ptr<mediacache::PlatformHttp>(
        new mediacache::OkHttpPlatformHttp(jvm, httpExecutor));

    if (connectivityPtr != 0) {
        auto* obs = reinterpret_cast<mediacache::ConnectivityObserver*>(connectivityPtr);
        config.connectivity = std::shared_ptr<mediacache::ConnectivityObserver>(
            obs, [](mediacache::ConnectivityObserver*){});
    }

    // In-process eviction OBJECT override (a Kotlin/native custom policy the
    // host built in-process). Wins over any factory/built-in the parser set
    // from the JSON (the Kotlin side omits the eviction keys in that case).
    if (customEvictionPolicyPtr != 0) {
        auto* sp = reinterpret_cast<std::shared_ptr<mediacache::IEvictionPolicy>*>(customEvictionPolicyPtr);
        config.evictionPolicy = *sp;
        delete sp;
    }

    // In-process cache-plugin OBJECTS (ownership transferred from Kotlin). Each
    // non-zero entry is a heap-allocated shared_ptr<CachePlugin>*; zero entries
    // are skipped. These are appended to whatever the parser resolved.
    if (cachePluginPtrs) {
        jsize len = env->GetArrayLength(cachePluginPtrs);
        if (len > 0) {
            std::vector<jlong> handles(len);
            env->GetLongArrayRegion(cachePluginPtrs, 0, len, handles.data());
            for (jlong h : handles) {
                if (h == 0) continue;
                auto* sp = reinterpret_cast<std::shared_ptr<mediacache::CachePlugin>*>(h);
                if (*sp) config.plugins.push_back(*sp);
                delete sp;
            }
        }
    }

    if (configResolver) {
        jobject globalResolver = env->NewGlobalRef(configResolver);
        config.resolveSignedUrl = [jvm, globalResolver](const std::string& cacheKey) -> mediacache::SignedUrlResult {
            return callJavaResolver(jvm, globalResolver, cacheKey);
        };
    }

    // No host logger means the core writes to logcat itself, from the emitting
    // thread. It is the sane default for a native-only consumer and costs no
    // bridge traffic at all.
    std::unique_ptr<LogBridge> logBridge;
    if (logCallback != nullptr) {
        logBridge = makeLogBridge(env, logCallback, forwardTrace == JNI_TRUE);
        if (!logBridge) LOGE("createCacheFromJson: could not bind the logger; using logcat");
    }
    if (logBridge) {
        config.logCallback = &kotlinSink;
        config.logCallbackUserData = logBridge.get();
    } else {
        config.logCallback = &logcatSink;
    }

    auto* cache = new mediacache::MediaCache(config);
    const auto handle = reinterpret_cast<jlong>(cache);
    if (logBridge) {
        std::lock_guard<std::mutex> lock(g_logBridgesMutex);
        g_logBridges[handle] = std::move(logBridge);
    }
    return handle;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroyCache(JNIEnv* env, jobject, jlong ptr) {
    // The cache goes first: its destructor logs, and its subsystems may log as
    // they drain, so the sink has to outlive it. Only then are the global refs
    // released - freeing them earlier would leave the sink holding a dangling
    // jobject for the length of teardown.
    delete toCache(ptr);

    std::unique_ptr<LogBridge> bridge;
    {
        std::lock_guard<std::mutex> lock(g_logBridgesMutex);
        auto it = g_logBridges.find(ptr);
        if (it != g_logBridges.end()) {
            bridge = std::move(it->second);
            g_logBridges.erase(it);
        }
    }
    if (bridge) bridge->release(env);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_flushIndex(JNIEnv*, jobject, jlong ptr) {
    toCache(ptr)->flushIndex();
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_checkStoragePressure(JNIEnv*, jobject, jlong ptr,
                                                      jlong deviceFreeBytes,
                                                      jboolean signalled) {
    // deviceFreeBytes < 0 delegates the probe to the core's installed
    // provider (std::filesystem::space on basePath by default).
    return static_cast<jlong>(toCache(ptr)->checkStoragePressure(
        static_cast<int64_t>(deviceFreeBytes), signalled == JNI_TRUE));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_markActive(JNIEnv*, jobject, jlong ptr) {
    toCache(ptr)->markActive();
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_runProactiveSweep(JNIEnv*, jobject, jlong ptr) {
    return toCache(ptr)->runProactiveSweep();
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_runIdleSweep(JNIEnv*, jobject, jlong ptr) {
    return toCache(ptr)->runIdleSweep();
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_runBackgroundSweep(JNIEnv*, jobject, jlong ptr) {
    return toCache(ptr)->runBackgroundSweep();
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_pin(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto k = jstringToString(env, cacheKey);
    toCache(ptr)->pin(k);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_unpin(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto k = jstringToString(env, cacheKey);
    toCache(ptr)->unpin(k);
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_setVideoEvictionMode(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jstring mode) {
    auto k = jstringToString(env, cacheKey);
    auto shape = videoShapeFromWire(jstringToString(env, mode));
    if (!shape.has_value()) return JNI_FALSE;
    return toCache(ptr)->setVideoEvictionMode(k, *shape) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_listChunksJSON(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    auto k = jstringToString(env, cacheKey);
    auto chunks = cache->listChunks(k);
    json arr = json::array();
    for (const auto& e : chunks) {
        json obj;
        obj["cacheKey"] = e.cacheKey;
        obj["url"] = e.url;
        obj["totalSize"] = e.totalSize;
        obj["cachedBytes"] = e.cachedBytes;
        obj["createdAt"] = e.createdAt;
        obj["lastAccessedAt"] = e.lastAccessedAt;
        obj["expiresAt"] = e.expiresAt;
        obj["complete"] = e.complete;
        obj["pinned"] = e.pinned;
        obj["chunkIndex"] = e.chunkIndex;
        obj["chunkStart"] = e.chunkStart;
        obj["chunkEnd"] = e.chunkEnd;
        obj["filename"] = e.filename;
        json tags = json::array();
        for (const auto& t : e.tags) tags.push_back(t);
        obj["tags"] = tags;
        arr.push_back(obj);
    }
    std::string s = arr.dump();
    return env->NewStringUTF(s.c_str());
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_readBlocking(JNIEnv* env, jobject, jlong ptr,
                                              jstring cacheKey, jlong offset,
                                              jbyteArray buffer, jint bufferOffset, jint length) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);

    // Get direct pointer to the JNI array - zero intermediate allocation
    jbyte* arrayPtr = env->GetByteArrayElements(buffer, nullptr);
    if (!arrayPtr) return -1;

    int result = cache->readBlockingInto(
        k, offset, offset + length,
        reinterpret_cast<uint8_t*>(arrayPtr + bufferOffset),
        static_cast<size_t>(length));

    // 0 = copy back & release; JNI_ABORT would discard writes
    env->ReleaseByteArrayElements(buffer, arrayPtr, 0);

    return result;
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_mapFile(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    auto mf = cache->mapFile(k);
    if (!mf.has_value() || !mf->valid()) return 0;
    auto* heap = new mediacache::MappedFile(std::move(*mf));
    return reinterpret_cast<jlong>(heap);
}

JNIEXPORT jobject JNICALL
Java_dev_mediacache_NativeBridge_getMapBuffer(JNIEnv* env, jobject, jlong handle) {
    if (handle == 0) return nullptr;
    auto* mf = reinterpret_cast<mediacache::MappedFile*>(handle);
    return env->NewDirectByteBuffer(
        const_cast<void*>(static_cast<const void*>(mf->data())),
        static_cast<jlong>(mf->size()));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_unmapFile(JNIEnv*, jobject, jlong handle) {
    if (handle != 0) {
        delete reinterpret_cast<mediacache::MappedFile*>(handle);
    }
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_getTotalSize(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    return cache->getTotalSize(jstringToString(env, cacheKey));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_requestRange(JNIEnv* env, jobject, jlong ptr,
                                              jstring cacheKey, jlong start, jlong end) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    auto entry = cache->getMetadata(k);
    std::string url = entry.has_value() ? entry->url : k;

    // Ensure index entry exists for this key
    if (!entry.has_value()) {
        mediacache::CacheEntry newEntry;
        newEntry.cacheKey = k;
        newEntry.url = url;
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        newEntry.createdAt = now;
        newEntry.lastAccessedAt = now;
        cache->index().put(newEntry);
    }

    if (end > start) {
        cache->downloadManager().downloadMissing(k, url, start, end);
    } else {
        mediacache::DownloadRequest req;
        req.cacheKey = k;
        req.url = url;
        req.fromBytes = (start > 0) ? start : -1;
        req.toBytes = -1;
        req.priority = mediacache::DownloadPriority::High;
        cache->downloadManager().enqueue(req);
    }
}

// --- Streaming sessions ---

struct SessionHandle {
    std::shared_ptr<mediacache::StreamingSession> session;
};

static SessionHandle* toSession(jlong ptr) {
    return reinterpret_cast<SessionHandle*>(ptr);
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createSession(JNIEnv* env, jobject, jlong ptr,
                                               jstring cacheKey, jstring url,
                                               jint downloadMode, jstring cacheStrategy) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    std::string u = jstringToString(env, url);

    if (!cache->index().has(k)) {
        mediacache::CacheEntry entry;
        entry.cacheKey = k;
        entry.url = u;
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        entry.createdAt = now;
        entry.lastAccessedAt = now;
        cache->index().put(entry);
    }

    mediacache::StreamingConfig config;
    config.downloadMode = (downloadMode == 1)
        ? mediacache::DownloadMode::Full
        : mediacache::DownloadMode::Progressive;
    config.cacheStrategy = jstringToString(env, cacheStrategy);
    auto session = cache->createStreamingSession(k, u, config);
    auto* handle = new SessionHandle{std::move(session)};
    return reinterpret_cast<jlong>(handle);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroySession(JNIEnv*, jobject, jlong sessionPtr) {
    delete toSession(sessionPtr);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_sessionRequestRange(JNIEnv*, jobject, jlong sessionPtr,
                                                      jlong start, jlong end) {
    toSession(sessionPtr)->session->requestRange(start, end);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_sessionReadBlocking(JNIEnv* env, jobject, jlong ptr,
                                                     jlong sessionPtr, jlong offset,
                                                     jbyteArray buffer, jint bufferOffset,
                                                     jint length) {
    auto* cache = toCache(ptr);
    // Held for the whole wait so a concurrent destroySession can't free it.
    auto session = toSession(sessionPtr)->session;
    jbyte* arrayPtr = env->GetByteArrayElements(buffer, nullptr);
    if (!arrayPtr) return -1;

    int result = cache->readSessionBlockingInto(
        *session, offset, offset + length,
        reinterpret_cast<uint8_t*>(arrayPtr + bufferOffset),
        static_cast<size_t>(length));

    env->ReleaseByteArrayElements(buffer, arrayPtr, 0);
    return result;
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_sessionTotalSize(JNIEnv*, jobject, jlong sessionPtr) {
    return toSession(sessionPtr)->session->totalSize();
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_sessionPlayerIdle(JNIEnv*, jobject, jlong sessionPtr) {
    toSession(sessionPtr)->session->playerIdle();
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_sessionAbort(JNIEnv*, jobject, jlong sessionPtr) {
    // Teardown: cancel the session's in-flight download so its bytes stop being
    // eviction-protected (isCacheKeyInFlight → false). playerIdle() intentionally
    // does NOT cancel in FULL mode (a paused player keeps buffering), so a
    // retired FULL background session needs this explicit abort before destroy.
    toSession(sessionPtr)->session->abort();
}

// --- Range queries ---

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_hasRange(JNIEnv* env, jobject, jlong ptr,
                                          jstring cacheKey, jlong start, jlong end) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    auto rangeMap = cache->rangeStore().getRangeMap(k);
    return static_cast<jboolean>(rangeMap.contains(start, end));
}

JNIEXPORT jlongArray JNICALL
Java_dev_mediacache_NativeBridge_getBufferedRanges(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    auto ranges = cache->getBufferedRanges(k);

    std::vector<jlong> flat;
    flat.reserve(ranges.size() * 2);
    for (const auto& r : ranges) {
        flat.push_back(r.fromBytes);
        flat.push_back(r.toBytes);
    }

    jlongArray result = env->NewLongArray(static_cast<jsize>(flat.size()));
    if (result && !flat.empty()) {
        env->SetLongArrayRegion(result, 0, static_cast<jsize>(flat.size()), flat.data());
    }
    return result;
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_getCachedBytes(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    return cache->rangeStore().getCachedBytes(k);
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_isComplete(JNIEnv* env, jobject, jlong ptr,
                                            jstring cacheKey, jlong totalSize) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    return static_cast<jboolean>(cache->rangeStore().isComplete(k, totalSize));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_deleteCacheKey(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    cache->invalidate(k);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_deleteAll(JNIEnv*, jobject, jlong ptr) {
    toCache(ptr)->clear();
}

// The entry's persisted request defaults, as the nested `requestDefaults`
// object every binding's entry carries (JS, React Native, Capacitor, Flutter
// iOS). The Flutter Android plugin passes this JSON to Dart as it is, so the
// keys and value types must match those bindings', not just what Kotlin reads.
static void appendRequestDefaultsJson(json& obj, const mediacache::CacheEntry& e) {
    json rd = json::object();
    if (!e.strategy.empty()) rd["strategy"] = e.strategy;
    static const char* const kPriorities[] = {"high", "normal", "low", "background"};
    if (e.priority >= 0 && e.priority < 4) rd["priority"] = kPriorities[e.priority];
    if (e.ignoreServerHeaders >= 0) rd["ignoreServerHeaders"] = (e.ignoreServerHeaders != 0);
    if (e.includeQueryString >= 0) rd["includeQueryString"] = (e.includeQueryString != 0);
    if (!e.credentials.empty()) rd["credentials"] = e.credentials;
    if (!e.naming.empty()) rd["naming"] = e.naming;
    if (!e.version.empty()) rd["version"] = e.version;
    if (!e.requestHeaders.empty()) {
        json h = json::object();
        for (const auto& [k, v] : e.requestHeaders) h[k] = v;
        rd["headers"] = h;
    }
    if (e.retry.has_value()) {
        rd["retry"] = json::parse(mediacache::retryPolicyToJsonString(*e.retry));
    }
    rd["refetchable"] = !e.url.empty();
    obj["requestDefaults"] = rd;
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_getIndexJSON(JNIEnv* env, jobject, jlong ptr) {
    auto* cache = toCache(ptr);
    auto entries = cache->listAll();
    json arr = json::array();
    for (const auto& e : entries) {
        json obj;
        obj["cacheKey"] = e.cacheKey;
        obj["url"] = e.url;
        obj["totalSize"] = e.totalSize;
        obj["cachedBytes"] = e.cachedBytes;
        obj["createdAt"] = e.createdAt;
        obj["lastAccessedAt"] = e.lastAccessedAt;
        obj["expiresAt"] = e.expiresAt;
        obj["complete"] = e.complete;
        obj["pinned"] = e.pinned;
        obj["chunkIndex"] = e.chunkIndex;
        if (!e.evictionGranularity.empty()) {
            auto chunks = cache->listChunks(e.cacheKey);
            obj["cachedChunkCount"] = static_cast<int>(chunks.size());
            if (e.totalSize > 0 && e.chunkType == "progressive" && e.segmentSize > 0) {
                obj["chunkCount"] = static_cast<int>((e.totalSize + e.segmentSize - 1) / e.segmentSize);
            } else {
                obj["chunkCount"] = static_cast<int>(chunks.size());
            }
        } else {
            obj["chunkCount"] = 0;
            obj["cachedChunkCount"] = 0;
        }
        obj["videoEvictionMode"] = e.evictionGranularity;
        obj["filename"] = e.filename;
        json tags = json::array();
        for (const auto& t : e.tags) tags.push_back(t);
        obj["tags"] = tags;
        appendRequestDefaultsJson(obj, e);
        arr.push_back(obj);
    }
    std::string s = arr.dump();
    return env->NewStringUTF(s.c_str());
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_getEntryJSON(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    auto opt = cache->getMetadata(k);
    if (!opt.has_value()) return nullptr;

    const auto& e = *opt;
    json obj;
    obj["cacheKey"] = e.cacheKey;
    obj["url"] = e.url;
    obj["totalSize"] = e.totalSize;
    obj["cachedBytes"] = e.cachedBytes;
    obj["createdAt"] = e.createdAt;
    obj["lastAccessedAt"] = e.lastAccessedAt;
    obj["expiresAt"] = e.expiresAt;
    obj["complete"] = e.complete;
    obj["pinned"] = e.pinned;
    obj["chunkIndex"] = e.chunkIndex;
    if (!e.evictionGranularity.empty()) {
        auto chunks = cache->listChunks(e.cacheKey);
        obj["cachedChunkCount"] = static_cast<int>(chunks.size());
        if (e.totalSize > 0 && e.chunkType == "progressive" && e.segmentSize > 0) {
            obj["chunkCount"] = static_cast<int>((e.totalSize + e.segmentSize - 1) / e.segmentSize);
        } else {
            obj["chunkCount"] = static_cast<int>(chunks.size());
        }
    } else {
        obj["chunkCount"] = 0;
        obj["cachedChunkCount"] = 0;
    }
    obj["videoEvictionMode"] = e.evictionGranularity;
    obj["filename"] = e.filename;
    json tags = json::array();
    for (const auto& t : e.tags) tags.push_back(t);
    obj["tags"] = tags;
    appendRequestDefaultsJson(obj, e);
    std::string s = obj.dump();
    return env->NewStringUTF(s.c_str());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_enqueueDownload(JNIEnv* env, jobject, jlong ptr,
                                                  jstring cacheKey, jstring url,
                                                  jlong fromBytes, jlong toBytes, jint priority) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    std::string u = jstringToString(env, url);

    // Ensure the index has an entry so clear()/stats()/listAll() can track this download
    if (!cache->index().has(k)) {
        mediacache::CacheEntry entry;
        entry.cacheKey = k;
        entry.url = u;
        auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::system_clock::now().time_since_epoch()).count();
        entry.createdAt = now;
        entry.lastAccessedAt = now;
        cache->index().put(entry);
    }

    mediacache::DownloadRequest req;
    req.cacheKey = k;
    req.url = u;
    req.fromBytes = fromBytes;
    req.toBytes = toBytes;
    req.priority = static_cast<mediacache::DownloadPriority>(priority);
    cache->downloadManager().enqueue(req);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_cancelDownload(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    cache->cancelDownload(k);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_cancelDownloadRequest(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jlong requestId) {
    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    cache->cancelDownload(k, static_cast<uint64_t>(requestId));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_cancelAllDownloads(JNIEnv*, jobject, jlong ptr) {
    toCache(ptr)->cancelAllDownloads();
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_setPriority(
    JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jint priority) {
    // Reprioritize an in-flight download. Mirrors
    // `MCNativeCache.setPriority(_:priority:)` on iOS and the JS
    // `Handle.setPriority(...)`. The C++ engine clamps `priority` into
    // its valid `DownloadPriority` range, so any out-of-range value is
    // safe - we just hand the int through verbatim.
    auto* cache = toCache(ptr);
    const char* cacheKeyStr = env->GetStringUTFChars(cacheKey, nullptr);
    cache->setPriority(cacheKeyStr, static_cast<mediacache::DownloadPriority>(priority));
    env->ReleaseStringUTFChars(cacheKey, cacheKeyStr);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_setProgressCadence(
    JNIEnv* env, jobject, jlong ptr, jint kind, jstring cacheKey, jint intervalMs, jlong minBytes) {
    // Subscription-driven producer cadence (design §10). The JS/Kotlin layer
    // already resolved the min across live subscribers; we just hand it to the
    // core, which feeds it to the CacheProgress / DownloadProgress coalescer.
    auto* cache = toCache(ptr);
    if (!cache) return;
    auto k = (kind == 1) ? mediacache::MediaCache::ProgressKind::Cache
                         : mediacache::MediaCache::ProgressKind::Download;
    std::string k2 = jstringToString(env, cacheKey);
    cache->setProgressCadence(k, k2, static_cast<int>(intervalMs),
                              static_cast<int64_t>(minBytes));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_clearProgressCadence(
    JNIEnv* env, jobject, jlong ptr, jint kind, jstring cacheKey) {
    auto* cache = toCache(ptr);
    if (!cache) return;
    auto k = (kind == 1) ? mediacache::MediaCache::ProgressKind::Cache
                         : mediacache::MediaCache::ProgressKind::Download;
    std::string k2 = jstringToString(env, cacheKey);
    cache->clearProgressCadence(k, k2);
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_getStatsJSON(JNIEnv* env, jobject, jlong ptr) {
    auto* cache = toCache(ptr);
    auto s = cache->stats();
    json obj;
    obj["totalSizeBytes"] = s.totalSizeBytes;
    obj["maxSizeBytes"] = s.maxSizeBytes;
    obj["entryCount"] = s.entryCount;
    obj["usagePercent"] = s.usagePercent;
    obj["activeDownloads"] = s.activeDownloads;
    obj["queuedDownloads"] = s.queuedDownloads;
    std::string str = obj.dump();
    return env->NewStringUTF(str.c_str());
}

// Cache-level fetch-ahead default (VideoPrefetchDefaults.bufferAheadMs, ms).
// Lets MediaCacheDataSource honor a cache-configured fetchAheadSeconds when a
// per-session override isn't supplied (mirrors the C++ session's own
// inheritance in makeStreamingSession). `0`/unset → caller falls back to 10s.
JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_getVideoBufferAheadMs(JNIEnv*, jobject, jlong ptr) {
    auto* cache = toCache(ptr);
    return static_cast<jlong>(cache->videoPrefetchDefaults().bufferAheadMs);
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_getMetricsJSON(JNIEnv* env, jobject, jlong ptr) {
    auto* cache = toCache(ptr);
    auto m = cache->getMetrics();
    json obj;
    obj["totalRequests"] = m.totalRequests;
    obj["cacheHits"] = m.cacheHits;
    obj["cacheMisses"] = m.cacheMisses;
    obj["hitRate"] = m.hitRate;
    obj["totalBytesDownloaded"] = m.totalBytesDownloaded;
    obj["totalBytesServedFromCache"] = m.totalBytesServedFromCache;
    obj["bandwidthSaved"] = m.bandwidthSaved;
    obj["bandwidthSavedPercent"] = m.bandwidthSavedPercent;
    obj["avgCacheLatencyMs"] = m.avgCacheLatencyMs;
    obj["avgNetworkLatencyMs"] = m.avgNetworkLatencyMs;
    obj["totalErrors"] = m.totalErrors;
    obj["totalRetries"] = m.totalRetries;
    obj["failedDownloads"] = m.failedDownloads;
    obj["activeDownloads"] = m.activeDownloads;
    obj["queuedDownloads"] = m.queuedDownloads;
    obj["completedDownloads"] = m.completedDownloads;
    obj["suppressedRequests"] = m.suppressedRequests;
    obj["activeFailures"] = m.activeFailures;
    std::string str = obj.dump();
    return env->NewStringUTF(str.c_str());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_resetMetrics(JNIEnv*, jobject, jlong ptr) {
    toCache(ptr)->resetMetrics();
}

// ── Negative cache ─────────────────────
JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_getFailureJSON(JNIEnv* env, jobject, jlong ptr,
                                                jstring urlOrCacheKey) {
    auto* cache = toCache(ptr);
    auto record = cache->getFailure(jstringToString(env, urlOrCacheKey));
    if (!record) return nullptr;
    json obj;
    obj["status"] = record->status;
    obj["errorCode"] = record->errorCode;
    obj["reason"] = record->reason;
    obj["firstFailedAt"] = record->firstFailedAt;
    obj["lastFailedAt"] = record->lastFailedAt;
    obj["consecutive"] = record->consecutive;
    obj["suppressUntil"] = record->suppressUntil;
    obj["suppressedHits"] = record->suppressedHits;
    std::string str = obj.dump();
    return env->NewStringUTF(str.c_str());
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_clearFailure(JNIEnv* env, jobject, jlong ptr,
                                              jstring urlOrCacheKey) {
    return toCache(ptr)->clearFailure(jstringToString(env, urlOrCacheKey))
               ? JNI_TRUE
               : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_clearFailures(JNIEnv*, jobject, jlong ptr) {
    return static_cast<jint>(toCache(ptr)->clearFailures());
}

static jstring resultToJson(JNIEnv* env, const mediacache::GetResult& result) {
    json obj;
    // Wire-format key is `src` to match the Kotlin/cross-platform
    // `CachedMedia.src` field name. C++ keeps `mediacache::GetResult.uri`
    // unchanged (canonical C++ name).
    obj["src"] = result.uri;
    obj["fromCache"] = result.fromCache;
    if (result.fromFallback) obj["fromFallback"] = true;
    obj["sizeBytes"] = result.sizeBytes;
    obj["cacheKey"] = result.cacheKey;
    if (!result.error.empty()) {
        obj["error"] = result.error;
    }
    if (!result.errorCode.empty()) {
        obj["errorCode"] = result.errorCode;
    }
    // The caller must pass `bodyHandle` to `NativeBridge.takeBody` exactly
    // once, or the body leaks.
    if (result.body) {
        obj["bodyHandle"] = reinterpret_cast<int64_t>(
            new std::shared_ptr<const std::vector<uint8_t>>(result.body));
    }
    std::string str = obj.dump();
    return env->NewStringUTF(str.c_str());
}

JNIEXPORT jbyteArray JNICALL
Java_dev_mediacache_NativeBridge_takeBody(JNIEnv* env, jobject, jlong handle) {
    if (handle == 0) return nullptr;
    std::unique_ptr<std::shared_ptr<const std::vector<uint8_t>>> holder(
        reinterpret_cast<std::shared_ptr<const std::vector<uint8_t>>*>(handle));
    const std::vector<uint8_t>& bytes = **holder;
    jbyteArray out = env->NewByteArray(static_cast<jsize>(bytes.size()));
    if (out) {
        env->SetByteArrayRegion(out, 0, static_cast<jsize>(bytes.size()),
                                reinterpret_cast<const jbyte*>(bytes.data()));
    }
    return out;
}

// Helper: call a Kotlin SignedUrlResolver from C++ via JNI.
// The resolver object must be a global ref that outlives the call.
static mediacache::SignedUrlResult callJavaResolver(JavaVM* jvm, jobject resolver,
                                                     const std::string& cacheKey) {
    JNIEnv* env = nullptr;
    bool attached = false;
    int status = jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
    if (status == JNI_EDETACHED) {
        jvm->AttachCurrentThread(&env, nullptr);
        attached = true;
    }
    if (!env) return {};

    jclass resolverClass = env->GetObjectClass(resolver);
    jmethodID resolveMethod = env->GetMethodID(resolverClass, "resolve",
        "(Ljava/lang/String;)Ldev/mediacache/SignedUrlResult;");
    env->DeleteLocalRef(resolverClass);
    if (!resolveMethod) {
        if (attached) jvm->DetachCurrentThread();
        return {};
    }

    jstring jKey = env->NewStringUTF(cacheKey.c_str());
    jobject jResult = env->CallObjectMethod(resolver, resolveMethod, jKey);
    env->DeleteLocalRef(jKey);

    mediacache::SignedUrlResult result;
    if (jResult) {
        jclass resultClass = env->GetObjectClass(jResult);
        jfieldID urlField = env->GetFieldID(resultClass, "url", "Ljava/lang/String;");
        jfieldID expiresField = env->GetFieldID(resultClass, "expiresAt", "J");
        auto jUrl = (jstring)env->GetObjectField(jResult, urlField);
        if (jUrl) {
            result.url = jstringToString(env, jUrl);
            env->DeleteLocalRef(jUrl);
        }
        result.expiresAt = env->GetLongField(jResult, expiresField);
        env->DeleteLocalRef(resultClass);
        env->DeleteLocalRef(jResult);
    }

    if (attached) jvm->DetachCurrentThread();
    return result;
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_get(
        JNIEnv* env, jobject, jlong ptr, jstring url,
        jstring strategy, jstring strategyConfigJson, jlong ttl,
        jstring cacheKey, jint ignoreServerHeaders,
        jobjectArray tags, jobjectArray headerKeys, jobjectArray headerValues,
        jobject resolver, jint pinned, jint includeQueryString,
        jstring retryConfigJson, jint priority,
        jlong fromBytes, jlong toBytes,
        jdouble fromSeconds, jdouble toSeconds,
        jstring version, jlong requestId, jstring negativeCacheJson,
        jlong connectTimeoutMs, jlong stallTimeoutMs, jlong maxInMemoryBodyBytes) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    mediacache::GetOptions opts;
    opts.timeouts = timeoutsFromJni(connectTimeoutMs, stallTimeoutMs);
    opts.maxInMemoryBodyBytes = maxInMemoryBodyBytes;
    // Unset: the engine falls through to the entry's strategy, then the cache
    // default.
    strategyFromJni(env, strategy, strategyConfigJson, opts);
    opts.ttl = ttl;
    // Per-call identity for subscriber-aware cancellation; 0 = none.
    opts.requestId = static_cast<uint64_t>(requestId);
    if (cacheKey) opts.cacheKey = jstringToString(env, cacheKey);
    opts.ignoreServerHeaders = ignoreServerHeaders != 0;
    // Change-detection re-render stamp - the C++ core writes it onto the entry
    // via applyRequestDefaultsToEntry on every resolve (hit or download).
    if (version) opts.version = jstringToString(env, version);

    if (tags) {
        int tagCount = env->GetArrayLength(tags);
        for (int i = 0; i < tagCount; ++i) {
            auto jTag = (jstring)env->GetObjectArrayElement(tags, i);
            if (jTag) opts.tags.push_back(jstringToString(env, jTag));
        }
    }
    if (headerKeys && headerValues) {
        int hCount = env->GetArrayLength(headerKeys);
        for (int i = 0; i < hCount; ++i) {
            auto jk = (jstring)env->GetObjectArrayElement(headerKeys, i);
            auto jv = (jstring)env->GetObjectArrayElement(headerValues, i);
            if (jk && jv) {
                opts.headers[jstringToString(env, jk)] = jstringToString(env, jv);
            }
        }
    }

    jobject globalResolver = nullptr;
    if (resolver) {
        globalResolver = env->NewGlobalRef(resolver);
        JavaVM* jvm = g_jvm;
        opts.resolveSignedUrl = [jvm, globalResolver](const std::string& cacheKey) -> mediacache::SignedUrlResult {
            return callJavaResolver(jvm, globalResolver, cacheKey);
        };
    }

    opts.pinned = pinned != 0;
    opts.includeQueryString = includeQueryString;
    if (retryConfigJson) {
        auto js = jstringToString(env, retryConfigJson);
        if (!js.empty()) {
            mediacache::RetryPolicy merged = cache->retryPolicy();
            if (mediacache::parseRetryPolicyJson(std::string_view(js), merged)) {
                opts.retry = merged;
            }
        }
    }
    if (negativeCacheJson) {
        auto js = jstringToString(env, negativeCacheJson);
        if (!js.empty()) {
            mediacache::NegativeCachePolicy merged = cache->negativeCachePolicy();
            if (mediacache::parseNegativeCachePolicyJson(std::string_view(js), merged)) {
                opts.negativeCache = merged;
            }
        }
    }
    if (priority >= 0 && priority <= 3) {
        opts.priority = static_cast<mediacache::DownloadPriority>(priority);
    }
    // else: leave opts.priority at its default (Normal).
    // Byte-range slice get(): routes into the composite offset path when a valid
    // window is set (end exclusive, > start >= 0). Default -1/-1 = whole resource.
    opts.fromBytes = fromBytes;
    opts.toBytes = toBytes;
    // Seconds window (progressive-MP4 slice get); honoured only when no byte
    // range is given. C++ resolves it against the moov, proportional to bytes.
    opts.fromSeconds = fromSeconds;
    opts.toSeconds = toSeconds;
    auto result = cache->get(jstringToString(env, url), opts);

    if (globalResolver) {
        env->DeleteGlobalRef(globalResolver);
    }

    return resultToJson(env, result);
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_has(JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    return static_cast<jboolean>(cache->has(jstringToString(env, cacheKey)));
}

// Shared marshaller for put/putFromPath. Strategy is ALWAYS treated as
// explicit on these paths because anything routed through the put bridge
// came from a Kotlin caller that picked a strategy deliberately; a caller
// that sent none gets cache-first.
static mediacache::GetOptions buildPutOptionsJni(
        JNIEnv* env, mediacache::MediaCache* cache,
        jlong ttl, jstring cacheKey, jint ignoreServerHeaders,
        jobjectArray tags, jobjectArray headerKeys, jobjectArray headerValues,
        jint pinned, jint includeQueryString,
        jstring retryConfigJson, jstring strategy, jstring strategyConfigJson, jint priority,
        jstring credentials, jstring naming, jstring filename, jstring version) {
    mediacache::GetOptions opts;
    strategyFromJni(env, strategy, strategyConfigJson, opts);
    if (opts.strategy.empty()) opts.strategy = mediacache::CacheStrategy::CacheFirst;
    opts.ttl = ttl;
    if (cacheKey) opts.cacheKey = jstringToString(env, cacheKey);
    opts.ignoreServerHeaders = ignoreServerHeaders != 0;
    opts.ignoreServerHeadersTri = (ignoreServerHeaders != 0) ? 1 : -1;

    if (tags) {
        int tagCount = env->GetArrayLength(tags);
        for (int i = 0; i < tagCount; ++i) {
            auto jTag = (jstring)env->GetObjectArrayElement(tags, i);
            if (jTag) opts.tags.push_back(jstringToString(env, jTag));
        }
    }
    if (headerKeys && headerValues) {
        int hCount = env->GetArrayLength(headerKeys);
        for (int i = 0; i < hCount; ++i) {
            auto jk = (jstring)env->GetObjectArrayElement(headerKeys, i);
            auto jv = (jstring)env->GetObjectArrayElement(headerValues, i);
            if (jk && jv) {
                opts.headers[jstringToString(env, jk)] = jstringToString(env, jv);
            }
        }
    }
    opts.pinned = pinned != 0;
    opts.includeQueryString = includeQueryString;
    if (retryConfigJson) {
        auto js = jstringToString(env, retryConfigJson);
        if (!js.empty()) {
            mediacache::RetryPolicy merged = cache->retryPolicy();
            if (mediacache::parseRetryPolicyJson(std::string_view(js), merged)) {
                opts.retry = merged;
            }
        }
    }
    if (priority >= 0 && priority <= 3) {
        opts.priority = static_cast<mediacache::DownloadPriority>(priority);
        opts.prioritySet = true;
    }
    if (credentials) opts.credentials = jstringToString(env, credentials);
    if (naming) opts.naming = jstringToString(env, naming);
    if (filename) opts.filename = jstringToString(env, filename);
    if (version) opts.version = jstringToString(env, version);
    return opts;
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_put(
        JNIEnv* env, jobject, jlong ptr, jstring url, jbyteArray data, jlong ttl,
        jstring cacheKey, jint ignoreServerHeaders,
        jobjectArray tags, jobjectArray headerKeys, jobjectArray headerValues,
        jint pinned, jint includeQueryString,
        jstring retryConfigJson, jstring strategy, jstring strategyConfigJson, jint priority,
        jstring credentials, jstring naming, jstring filename, jstring version) {
    auto* cache = toCache(ptr);
    auto opts = buildPutOptionsJni(env, cache, ttl, cacheKey, ignoreServerHeaders,
        tags, headerKeys, headerValues, pinned, includeQueryString,
        retryConfigJson, strategy, strategyConfigJson, priority, credentials, naming, filename, version);

    std::string urlStr = url ? jstringToString(env, url) : std::string{};

    jbyte* dataPtr = nullptr;
    jsize dataLen = 0;
    if (data) {
        dataLen = env->GetArrayLength(data);
        dataPtr = env->GetByteArrayElements(data, nullptr);
    }

    std::string resolvedCacheKey = cache->put(
        urlStr,
        reinterpret_cast<const uint8_t*>(dataPtr),
        static_cast<size_t>(dataLen),
        opts);

    if (data && dataPtr) {
        env->ReleaseByteArrayElements(data, dataPtr, JNI_ABORT);
    }

    if (resolvedCacheKey.empty()) return nullptr;
    return env->NewStringUTF(resolvedCacheKey.c_str());
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_putFromPath(
        JNIEnv* env, jobject, jlong ptr, jstring url, jstring srcPath, jboolean move,
        jlong ttl, jstring cacheKey, jint ignoreServerHeaders,
        jobjectArray tags, jobjectArray headerKeys, jobjectArray headerValues,
        jint pinned, jint includeQueryString,
        jstring retryConfigJson, jstring strategy, jstring strategyConfigJson, jint priority,
        jstring credentials, jstring naming, jstring filename, jstring version) {
    auto* cache = toCache(ptr);
    if (!srcPath) return nullptr;
    auto opts = buildPutOptionsJni(env, cache, ttl, cacheKey, ignoreServerHeaders,
        tags, headerKeys, headerValues, pinned, includeQueryString,
        retryConfigJson, strategy, strategyConfigJson, priority, credentials, naming, filename, version);

    std::string urlStr = url ? jstringToString(env, url) : std::string{};
    std::string srcStr = jstringToString(env, srcPath);

    std::string resolvedCacheKey = cache->putFromPath(urlStr, srcStr, opts, move == JNI_TRUE);
    if (resolvedCacheKey.empty()) return nullptr;
    return env->NewStringUTF(resolvedCacheKey.c_str());
}

// Streaming with the full per-request option bundle - makes the streamed video
// a first-class cache entry (ttl/tags/headers/credentials/priority/retry/
// resolveSignedUrl), plus an optional per-call eviction granularity. Reuses the
// shared `buildPutOptionsJni` marshaller for the persisted-defaults subset and
// wires the signed-URL resolver inline like the `get` bridge. Defined here
// (after buildPutOptionsJni / callJavaResolver) so both helpers are in scope.
JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createSessionOpts(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jstring url,
        jint downloadMode, jstring strategy, jstring strategyConfigJson, jlong ttl,
        jstring optionsCacheKey, jint ignoreServerHeaders,
        jobjectArray tags, jobjectArray headerKeys, jobjectArray headerValues,
        jobject resolver, jint pinned, jint includeQueryString,
        jstring retryConfigJson, jint priority,
        jstring credentials, jstring version, jstring videoEvictionMode,
        jlong prefetchBytes, jlong prefetchSeconds, jstring videoStorageMode,
        jlong chunkSizeBytes, jlong fetchAheadSeconds,
        jlong connectTimeoutMs, jlong stallTimeoutMs, jlong maxInMemoryBodyBytes) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    std::string u = jstringToString(env, url);

    mediacache::StreamingConfig config;
    config.downloadMode = (downloadMode == 1)
        ? mediacache::DownloadMode::Full
        : mediacache::DownloadMode::Progressive;

    config.requestOptions = buildPutOptionsJni(
        env, cache, ttl, optionsCacheKey, ignoreServerHeaders,
        tags, headerKeys, headerValues, pinned, includeQueryString,
        retryConfigJson, strategy, strategyConfigJson, priority, credentials,
        /*naming*/ nullptr, /*filename*/ nullptr, version);
    config.requestOptions.timeouts = timeoutsFromJni(connectTimeoutMs, stallTimeoutMs);
    config.requestOptions.maxInMemoryBodyBytes = maxInMemoryBodyBytes;
    config.cacheStrategy = config.requestOptions.strategy;

    jobject globalResolver = nullptr;
    if (resolver) {
        globalResolver = env->NewGlobalRef(resolver);
        JavaVM* jvm = g_jvm;
        config.requestOptions.resolveSignedUrl =
            [jvm, globalResolver](const std::string& rk) -> mediacache::SignedUrlResult {
                return callJavaResolver(jvm, globalResolver, rk);
            };
    }

    config.videoEvictionMode = videoShapeFromWire(jstringToString(env, videoEvictionMode));
    config.prefetchBytes = prefetchBytes;
    config.prefetchSeconds = prefetchSeconds;
    config.videoStorageMode = videoShapeFromWire(jstringToString(env, videoStorageMode));
    config.chunkSizeBytes = chunkSizeBytes;
    if (fetchAheadSeconds > 0) config.prefetchWindowMs = fetchAheadSeconds * 1000;

    auto session = cache->createStreamingSession(k, u, config);

    if (globalResolver) {
        env->DeleteGlobalRef(globalResolver);
    }

    auto* handle = new SessionHandle{std::move(session)};
    return reinterpret_cast<jlong>(handle);
}

// Detached feed-warm: same option marshalling as createSessionOpts, but drives
// the head-warm via MediaCache::prefetchStream and returns no handle (the core
// auto-releases the session once the warm is in flight). prefetchBytes/
// prefetchSeconds carry the head size; the entry is always registered.
JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_prefetchStream(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jstring url,
        jstring strategy, jstring strategyConfigJson, jlong ttl,
        jstring optionsCacheKey, jint ignoreServerHeaders,
        jobjectArray tags, jobjectArray headerKeys, jobjectArray headerValues,
        jobject resolver, jint pinned, jint includeQueryString,
        jstring retryConfigJson, jint priority,
        jstring credentials, jstring version, jstring videoEvictionMode,
        jlong prefetchBytes, jlong prefetchSeconds, jstring videoStorageMode,
        jlong chunkSizeBytes, jlong fetchAheadSeconds, jint variantPreference, jlong maxBitrate,
        jlong connectTimeoutMs, jlong stallTimeoutMs, jlong maxInMemoryBodyBytes) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    std::string k = jstringToString(env, cacheKey);
    std::string u = jstringToString(env, url);

    mediacache::StreamingConfig config;
    config.downloadMode = mediacache::DownloadMode::Progressive;  // feed warm

    config.requestOptions = buildPutOptionsJni(
        env, cache, ttl, optionsCacheKey, ignoreServerHeaders,
        tags, headerKeys, headerValues, pinned, includeQueryString,
        retryConfigJson, strategy, strategyConfigJson, priority, credentials,
        /*naming*/ nullptr, /*filename*/ nullptr, version);
    config.requestOptions.timeouts = timeoutsFromJni(connectTimeoutMs, stallTimeoutMs);
    config.requestOptions.maxInMemoryBodyBytes = maxInMemoryBodyBytes;
    config.cacheStrategy = config.requestOptions.strategy;

    jobject globalResolver = nullptr;
    if (resolver) {
        globalResolver = env->NewGlobalRef(resolver);
        JavaVM* jvm = g_jvm;
        config.requestOptions.resolveSignedUrl =
            [jvm, globalResolver](const std::string& rk) -> mediacache::SignedUrlResult {
                return callJavaResolver(jvm, globalResolver, rk);
            };
    }

    config.videoEvictionMode = videoShapeFromWire(jstringToString(env, videoEvictionMode));
    config.videoStorageMode = videoShapeFromWire(jstringToString(env, videoStorageMode));
    config.chunkSizeBytes = chunkSizeBytes;
    if (fetchAheadSeconds > 0) config.prefetchWindowMs = fetchAheadSeconds * 1000;

    cache->prefetchStream(k, u, prefetchBytes, prefetchSeconds, config,
                          variantPreference, maxBitrate);

    if (globalResolver) {
        env->DeleteGlobalRef(globalResolver);
    }
}

static mediacache::InvalidationMode invalidationMode(jboolean soft) {
    return soft ? mediacache::InvalidationMode::Soft : mediacache::InvalidationMode::Hard;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_invalidate(JNIEnv* env, jobject, jlong ptr, jstring cacheKey,
                                            jboolean soft) {
    auto* cache = toCache(ptr);
    cache->invalidate(jstringToString(env, cacheKey), invalidationMode(soft));
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_invalidateMany(JNIEnv* env, jobject, jlong ptr, jobjectArray cacheKeys,
                                                jboolean soft) {
    auto* cache = toCache(ptr);
    std::vector<std::string> list;
    if (cacheKeys) {
        int count = env->GetArrayLength(cacheKeys);
        list.reserve(static_cast<size_t>(count));
        for (int i = 0; i < count; ++i) {
            auto jKey = (jstring)env->GetObjectArrayElement(cacheKeys, i);
            if (jKey) {
                list.push_back(jstringToString(env, jKey));
                env->DeleteLocalRef(jKey);
            }
        }
    }
    return cache->invalidateMany(list, invalidationMode(soft));
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_invalidateByTag(JNIEnv* env, jobject, jlong ptr, jstring tag,
                                                 jboolean soft) {
    auto* cache = toCache(ptr);
    return cache->invalidateByTag(jstringToString(env, tag), invalidationMode(soft));
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_revalidate(JNIEnv* env, jobject, jlong ptr, jstring cacheKey,
                                            jboolean force) {
    auto* cache = toCache(ptr);
    mediacache::RevalidateOptions opts;
    opts.force = force;
    mediacache::RevalidateResult r = cache->revalidate(jstringToString(env, cacheKey), opts);
    json obj;
    obj["status"] = mediacache::revalidateStatusName(r.status);
    obj["cacheKey"] = r.cacheKey;
    obj["sizeBytes"] = r.sizeBytes;
    obj["uri"] = r.uri;
    if (r.status == mediacache::RevalidateStatus::Failed) obj["error"] = r.error;
    if (!r.errorCode.empty()) obj["errorCode"] = r.errorCode;
    if (!r.reason.empty()) obj["reason"] = r.reason;
    std::string str = obj.dump();
    return env->NewStringUTF(str.c_str());
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_syncCache(JNIEnv* env, jobject, jlong ptr, jint removeOrphans) {
    auto* cache = toCache(ptr);
    // Three-state, like mc_sync: negative inherits the configured policy.
    std::optional<bool> ro;
    if (removeOrphans >= 0) ro = (removeOrphans != 0);
    auto result = cache->sync(ro);
    json obj;
    json orphanedEntries = json::array();
    for (const auto& e : result.orphanedEntries) orphanedEntries.push_back(e);
    obj["orphanedEntries"] = static_cast<int>(result.orphanedEntries.size());
    json orphanedFiles = json::array();
    for (const auto& f : result.orphanedFiles) orphanedFiles.push_back(f);
    obj["orphanedFiles"] = static_cast<int>(result.orphanedFiles.size());
    obj["removedFiles"] = result.removedOrphanedFiles;
    obj["repairedEntries"] = result.repairedEntries;
    std::string str = obj.dump();
    return env->NewStringUTF(str.c_str());
}

// --- Events ---

static std::mutex g_listenerMutex;
static int g_nextListenerId = 1;
static std::unordered_map<int, std::function<void()>> g_unsubscribers;

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_onEvent(JNIEnv* env, jobject, jlong ptr,
                                         jint eventType, jobject callback) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    jobject globalCallback = env->NewGlobalRef(callback);
    jclass cls = env->GetObjectClass(callback);
    jmethodID method = env->GetMethodID(cls, "onEvent", "(ILjava/lang/String;JD)V");
    env->DeleteLocalRef(cls);

    int listenerId;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        listenerId = g_nextListenerId++;
    }

    auto unsub = cache->on(static_cast<mediacache::EventType>(eventType),
        [globalCallback, method, cache](const mediacache::CacheEvent& event) {
            JNIEnv* env = nullptr;
            bool attached = false;
            int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
            if (status == JNI_EDETACHED) {
                g_jvm->AttachCurrentThread(&env, nullptr);
                attached = true;
            }
            if (!env) return;

            jstring cacheKey = env->NewStringUTF(event.cacheKey.c_str());
            env->CallVoidMethod(globalCallback, method,
                static_cast<jint>(event.type), cacheKey,
                static_cast<jlong>(event.sizeBytes), event.percent);
            reportListenerThrew(env, cache, static_cast<int>(event.type));
            env->DeleteLocalRef(cacheKey);

            if (attached) g_jvm->DetachCurrentThread();
        });

    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        g_unsubscribers[listenerId] = [unsub = std::move(unsub), globalCallback]() {
            unsub();
            JNIEnv* env = nullptr;
            if (g_jvm) {
                bool attached = false;
                int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
                if (status == JNI_EDETACHED) {
                    g_jvm->AttachCurrentThread(&env, nullptr);
                    attached = true;
                }
                if (env) {
                    env->DeleteGlobalRef(globalCallback);
                    if (attached) g_jvm->DetachCurrentThread();
                }
            }
        };
    }

    return listenerId;
}

// `KeyedEventCallback` has two `onEvent` overloads: the original six-argument
// one and a ten-argument one adding `reason` + the negative-cache trio. We
// prefer the wider overload and fall back, so a subscriber compiled against
// the older interface keeps working.
struct KeyedCallbackMethod {
    jmethodID method = nullptr;
    bool wide = false;
};

static KeyedCallbackMethod resolveKeyedCallback(JNIEnv* env, jobject callback) {
    jclass cls = env->GetObjectClass(callback);
    KeyedCallbackMethod out;
    out.method = env->GetMethodID(
        cls, "onEvent", "(ILjava/lang/String;JDJJLjava/lang/String;IIJ)V");
    out.wide = out.method != nullptr;
    if (!out.method) {
        // A failed lookup leaves a pending NoSuchMethodError that would trip
        // the very next JNI call.
        env->ExceptionClear();
        out.method =
            env->GetMethodID(cls, "onEvent", "(ILjava/lang/String;JDJJ)V");
    }
    env->DeleteLocalRef(cls);
    return out;
}

static void invokeKeyedCallback(JNIEnv* env, jobject callback,
                                const KeyedCallbackMethod& m,
                                const mediacache::CacheEvent& event) {
    jstring cacheKey = env->NewStringUTF(event.cacheKey.c_str());
    if (m.wide) {
        // Null rather than "" where the core left `reason` unset, so the
        // common case - a progress tick - still allocates just the one string.
        jstring reason = event.reason.empty()
                             ? nullptr
                             : env->NewStringUTF(event.reason.c_str());
        env->CallVoidMethod(callback, m.method, static_cast<jint>(event.type),
                            cacheKey, static_cast<jlong>(event.sizeBytes),
                            event.percent,
                            static_cast<jlong>(event.bytesReceived),
                            static_cast<jlong>(event.totalBytes), reason,
                            static_cast<jint>(event.httpStatus),
                            static_cast<jint>(event.consecutiveFailures),
                            static_cast<jlong>(event.suppressUntil));
        if (reason) env->DeleteLocalRef(reason);
    } else {
        env->CallVoidMethod(callback, m.method, static_cast<jint>(event.type),
                            cacheKey, static_cast<jlong>(event.sizeBytes),
                            event.percent,
                            static_cast<jlong>(event.bytesReceived),
                            static_cast<jlong>(event.totalBytes));
    }
    env->DeleteLocalRef(cacheKey);
}

// Cache-level subscription that delivers the *full* event shape via the
// `KeyedEventCallback` JVM interface (adds `bytesReceived` /
// `totalBytes`). Functionally identical to `onEvent` apart from the
// callback signature - exposed so the React Native bridge and the
// `Handle` facade can subscribe through the richer marshalling without
// a parallel native path.
JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_onEventKeyed(JNIEnv* env, jobject, jlong ptr,
                                              jint eventType, jobject callback) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    jobject globalCallback = env->NewGlobalRef(callback);
    KeyedCallbackMethod method = resolveKeyedCallback(env, callback);

    int listenerId;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        listenerId = g_nextListenerId++;
    }

    auto unsub = cache->on(static_cast<mediacache::EventType>(eventType),
        [globalCallback, method, cache](const mediacache::CacheEvent& event) {
            JNIEnv* env = nullptr;
            bool attached = false;
            int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
            if (status == JNI_EDETACHED) {
                g_jvm->AttachCurrentThread(&env, nullptr);
                attached = true;
            }
            if (!env) return;

            invokeKeyedCallback(env, globalCallback, method, event);
            reportListenerThrew(env, cache, static_cast<int>(event.type));

            if (attached) g_jvm->DetachCurrentThread();
        });

    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        g_unsubscribers[listenerId] = [unsub = std::move(unsub), globalCallback]() {
            unsub();
            JNIEnv* env = nullptr;
            if (g_jvm) {
                bool attached = false;
                int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
                if (status == JNI_EDETACHED) {
                    g_jvm->AttachCurrentThread(&env, nullptr);
                    attached = true;
                }
                if (env) {
                    env->DeleteGlobalRef(globalCallback);
                    if (attached) g_jvm->DetachCurrentThread();
                }
            }
        };
    }

    return listenerId;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_removeEvent(JNIEnv*, jobject, jlong, jint listenerId) {
    std::lock_guard<std::mutex> lock(g_listenerMutex);
    auto it = g_unsubscribers.find(listenerId);
    if (it != g_unsubscribers.end()) {
        it->second();
        g_unsubscribers.erase(it);
    }
}

// ─── Per-key event subscription ───────────────────────────────────────────
//
// Mirrors the iOS shim's `onForCacheKey:` method. Backed by the C++
// `EventEmitter::onForCacheKey` indexed map so emit fan-out is O(1) by key.
// The returned listener id reuses the same `g_unsubscribers` table as
// `onEvent`, so `removeEvent` works for both subscription kinds.

JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_onEventForCacheKey(
        JNIEnv* env, jobject, jlong ptr,
        jstring cacheKey, jint eventType, jobject callback) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    jobject globalCallback = env->NewGlobalRef(callback);
    KeyedCallbackMethod method = resolveKeyedCallback(env, callback);

    int listenerId;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        listenerId = g_nextListenerId++;
    }

    const char* keyChars = env->GetStringUTFChars(cacheKey, nullptr);
    std::string cacheKeyStr(keyChars ? keyChars : "");
    env->ReleaseStringUTFChars(cacheKey, keyChars);

    auto unsub = cache->eventEmitter().onForCacheKey(
        static_cast<mediacache::EventType>(eventType),
        cacheKeyStr,
        [globalCallback, method, cache](const mediacache::CacheEvent& event) {
            JNIEnv* env = nullptr;
            bool attached = false;
            int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
            if (status == JNI_EDETACHED) {
                g_jvm->AttachCurrentThread(&env, nullptr);
                attached = true;
            }
            if (!env) return;

            invokeKeyedCallback(env, globalCallback, method, event);
            reportListenerThrew(env, cache, static_cast<int>(event.type));

            if (attached) g_jvm->DetachCurrentThread();
        });

    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        g_unsubscribers[listenerId] = [unsub = std::move(unsub), globalCallback]() {
            unsub();
            JNIEnv* env = nullptr;
            if (g_jvm) {
                bool attached = false;
                int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
                if (status == JNI_EDETACHED) {
                    g_jvm->AttachCurrentThread(&env, nullptr);
                    attached = true;
                }
                if (env) {
                    env->DeleteGlobalRef(globalCallback);
                    if (attached) g_jvm->DetachCurrentThread();
                }
            }
        };
    }

    return listenerId;
}

// ─── Per-key event subscription with ranges in payload ────────────────────
//
// Like `onEventForCacheKey`, but the callback (`KeyedRangeEventCallback`) also
// receives the merged cached byte `ranges` (flattened long[] of start,end
// pairs). `wantsRanges` is threaded to the C++ `EventEmitter::onForCacheKey` so the
// core only materialises ranges for opted-in keys; when false the array is
// always empty. Mirrors the iOS `onForCacheKey:wantsRanges:` path.
JNIEXPORT jint JNICALL
Java_dev_mediacache_NativeBridge_onEventForCacheKeyRanges(
        JNIEnv* env, jobject, jlong ptr,
        jstring cacheKey, jint eventType, jboolean wantsRanges, jobject callback) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);

    auto* cache = toCache(ptr);
    jobject globalCallback = env->NewGlobalRef(callback);
    jclass cls = env->GetObjectClass(callback);
    // `KeyedRangeEventCallback.onEvent(type, key, sizeBytes, percent,
    //  bytesReceived, totalBytes, ranges)`
    jmethodID method = env->GetMethodID(cls, "onEvent", "(ILjava/lang/String;JDJJ[J)V");
    env->DeleteLocalRef(cls);

    int listenerId;
    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        listenerId = g_nextListenerId++;
    }

    const char* keyChars = env->GetStringUTFChars(cacheKey, nullptr);
    std::string cacheKeyStr(keyChars ? keyChars : "");
    env->ReleaseStringUTFChars(cacheKey, keyChars);

    auto unsub = cache->eventEmitter().onForCacheKey(
        static_cast<mediacache::EventType>(eventType),
        cacheKeyStr,
        [globalCallback, method, cache](const mediacache::CacheEvent& event) {
            JNIEnv* env = nullptr;
            bool attached = false;
            int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
            if (status == JNI_EDETACHED) {
                g_jvm->AttachCurrentThread(&env, nullptr);
                attached = true;
            }
            if (!env) return;

            jstring cacheKey = env->NewStringUTF(event.cacheKey.c_str());

            std::vector<jlong> flat;
            flat.reserve(event.ranges.size() * 2);
            for (const auto& r : event.ranges) {
                flat.push_back(r.fromBytes);
                flat.push_back(r.toBytes);
            }
            jlongArray ranges = env->NewLongArray(static_cast<jsize>(flat.size()));
            if (ranges && !flat.empty()) {
                env->SetLongArrayRegion(ranges, 0,
                    static_cast<jsize>(flat.size()), flat.data());
            }

            env->CallVoidMethod(globalCallback, method,
                static_cast<jint>(event.type), cacheKey,
                static_cast<jlong>(event.sizeBytes), event.percent,
                static_cast<jlong>(event.bytesReceived),
                static_cast<jlong>(event.totalBytes), ranges);
            reportListenerThrew(env, cache, static_cast<int>(event.type));
            env->DeleteLocalRef(cacheKey);
            if (ranges) env->DeleteLocalRef(ranges);

            if (attached) g_jvm->DetachCurrentThread();
        },
        wantsRanges == JNI_TRUE);

    {
        std::lock_guard<std::mutex> lock(g_listenerMutex);
        g_unsubscribers[listenerId] = [unsub = std::move(unsub), globalCallback]() {
            unsub();
            JNIEnv* env = nullptr;
            if (g_jvm) {
                bool attached = false;
                int status = g_jvm->GetEnv((void**)&env, JNI_VERSION_1_6);
                if (status == JNI_EDETACHED) {
                    g_jvm->AttachCurrentThread(&env, nullptr);
                    attached = true;
                }
                if (env) {
                    env->DeleteGlobalRef(globalCallback);
                    if (attached) g_jvm->DetachCurrentThread();
                }
            }
        };
    }

    return listenerId;
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_hasListenersForCacheKey(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jint eventType) {
    auto* cache = toCache(ptr);
    const char* keyChars = env->GetStringUTFChars(cacheKey, nullptr);
    std::string cacheKeyStr(keyChars ? keyChars : "");
    env->ReleaseStringUTFChars(cacheKey, keyChars);
    return cache->eventEmitter().hasListenersFor(
        static_cast<mediacache::EventType>(eventType), cacheKeyStr) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_resolveCacheKey(
        JNIEnv* env, jobject, jlong ptr, jstring url,
        jstring cacheKey, jint includeQueryString) {
    auto* cache = toCache(ptr);

    const char* urlChars = env->GetStringUTFChars(url, nullptr);
    std::string urlStr(urlChars ? urlChars : "");
    env->ReleaseStringUTFChars(url, urlChars);

    mediacache::GetOptions opts;
    if (cacheKey) {
        const char* ckChars = env->GetStringUTFChars(cacheKey, nullptr);
        opts.cacheKey = ckChars ? ckChars : "";
        env->ReleaseStringUTFChars(cacheKey, ckChars);
    }
    // C++ uses -1/0/1 sentinel (`-1` = inherit cache default). Forward
    // verbatim - the Kotlin caller passes the same convention.
    opts.includeQueryString = static_cast<int>(includeQueryString);

    std::string resolved = cache->resolveCacheKey(urlStr, opts);
    return env->NewStringUTF(resolved.c_str());
}

// --- Connectivity ---

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createConnectivityObserver(JNIEnv*, jobject) {
    return reinterpret_cast<jlong>(new mediacache::ConnectivityObserver());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroyConnectivityObserver(JNIEnv*, jobject, jlong ptr) {
    delete reinterpret_cast<mediacache::ConnectivityObserver*>(ptr);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_setOnline(JNIEnv*, jobject, jlong observerPtr, jboolean online) {
    if (observerPtr != 0) {
        reinterpret_cast<mediacache::ConnectivityObserver*>(observerPtr)->setOnline(online != JNI_FALSE);
    }
}

// --- Tee buffer ---

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_computeTeeCapacity(JNIEnv*, jobject,
                                                     jlong totalSize, jdouble durationMs) {
    return static_cast<jlong>(mediacache::computeTeeCapacity(totalSize, durationMs));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_resizeTee(JNIEnv* env, jobject, jlong cachePtr,
                                            jstring jKey, jlong capacity) {
    auto* cache = reinterpret_cast<mediacache::MediaCache*>(cachePtr);
    const char* cacheKey = env->GetStringUTFChars(jKey, nullptr);
    cache->teeBuffer().resize(cacheKey, static_cast<size_t>(capacity));
    env->ReleaseStringUTFChars(jKey, cacheKey);
}

// --- Custom eviction policy ---

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createCustomEvictionPolicy(JNIEnv*, jobject, jlong rawPtr) {
    if (rawPtr == 0) return 0;
    auto* src = reinterpret_cast<std::shared_ptr<mediacache::IEvictionPolicy>*>(rawPtr);
    return reinterpret_cast<jlong>(new std::shared_ptr<mediacache::IEvictionPolicy>(*src));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroyCustomEvictionPolicy(JNIEnv*, jobject, jlong handle) {
    delete reinterpret_cast<std::shared_ptr<mediacache::IEvictionPolicy>*>(handle);
}

// --- Eviction policy factory registry JNI ---

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createEvictionPolicyFromFactory__Ljava_lang_String_2(JNIEnv* env, jobject, jstring jTypeName) {
    auto typeName = jstringToString(env, jTypeName);
    auto sp = mediacache::createEvictionPolicyFromFactory(typeName);
    if (!sp) return 0;
    return reinterpret_cast<jlong>(new std::shared_ptr<mediacache::IEvictionPolicy>(std::move(sp)));
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createEvictionPolicyFromFactory__Ljava_lang_String_2Ljava_lang_String_2(
        JNIEnv* env, jobject, jstring jTypeName, jstring jConfigJson) {
    auto typeName = jstringToString(env, jTypeName);
    mediacache::ScalarConfig cfg;
    if (jConfigJson) cfg = mediacache::scalarConfigFromJson(jstringToString(env, jConfigJson));
    auto sp = mediacache::createEvictionPolicyFromFactory(typeName, cfg);
    if (!sp) return 0;
    return reinterpret_cast<jlong>(new std::shared_ptr<mediacache::IEvictionPolicy>(std::move(sp)));
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_hasEvictionPolicyFactory(JNIEnv* env, jobject, jstring jTypeName) {
    auto typeName = jstringToString(env, jTypeName);
    return mediacache::hasEvictionPolicyFactory(typeName) ? JNI_TRUE : JNI_FALSE;
}

// --- Cache strategies ---

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_getStrategy(JNIEnv* env, jobject, jlong ptr) {
    return env->NewStringUTF(toCache(ptr)->strategy().c_str());
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_isKnownStrategyType(JNIEnv* env, jobject, jstring jType) {
    auto type = jstringToString(env, jType);
    if (type.empty()) return JNI_FALSE;
    return mediacache::isBuiltInStrategyType(type) || mediacache::hasCacheStrategyFactory(type)
        ? JNI_TRUE : JNI_FALSE;
}

// --- Cache plugin factory registry JNI ---
// Mirrors the eviction-policy registry above. Users register their
// plugin factories from their app's native code (linked into the same
// .so as libmediacache) via mediacache::registerCachePluginFactory().

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createCachePluginFromFactory__Ljava_lang_String_2(
        JNIEnv* env, jobject, jstring jTypeName) {
    auto typeName = jstringToString(env, jTypeName);
    auto sp = mediacache::createCachePluginFromFactory(typeName, {});
    if (!sp) return 0;
    return reinterpret_cast<jlong>(new std::shared_ptr<mediacache::CachePlugin>(std::move(sp)));
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createCachePluginFromFactory__Ljava_lang_String_2Ljava_lang_String_2(
        JNIEnv* env, jobject, jstring jTypeName, jstring jConfigJson) {
    auto typeName = jstringToString(env, jTypeName);
    mediacache::ScalarConfig cfg;
    if (jConfigJson) cfg = mediacache::scalarConfigFromJson(jstringToString(env, jConfigJson));
    auto sp = mediacache::createCachePluginFromFactory(typeName, cfg);
    if (!sp) return 0;
    return reinterpret_cast<jlong>(new std::shared_ptr<mediacache::CachePlugin>(std::move(sp)));
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_hasCachePluginFactory(JNIEnv* env, jobject, jstring jTypeName) {
    auto typeName = jstringToString(env, jTypeName);
    return mediacache::hasCachePluginFactory(typeName) ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroyCachePluginHandle(JNIEnv*, jobject, jlong handle) {
    if (handle == 0) return;
    delete reinterpret_cast<std::shared_ptr<mediacache::CachePlugin>*>(handle);
}

// ── Composite members + VideoMemberStore (HLS/DASH, byte-range get) ─────

static jbyteArray bytesToJava(JNIEnv* env, const std::vector<uint8_t>& v) {
    jbyteArray arr = env->NewByteArray(static_cast<jsize>(v.size()));
    if (!arr) return nullptr;
    if (!v.empty()) {
        env->SetByteArrayRegion(arr, 0, static_cast<jsize>(v.size()),
                                reinterpret_cast<const jbyte*>(v.data()));
    }
    return arr;
}

static std::unordered_map<std::string, std::string> headersFromJava(
        JNIEnv* env, jobjectArray keys, jobjectArray values) {
    std::unordered_map<std::string, std::string> out;
    if (keys && values) {
        int n = env->GetArrayLength(keys);
        for (int i = 0; i < n; ++i) {
            auto jk = (jstring)env->GetObjectArrayElement(keys, i);
            auto jv = (jstring)env->GetObjectArrayElement(values, i);
            if (jk && jv) out[jstringToString(env, jk)] = jstringToString(env, jv);
        }
    }
    return out;
}

// (fromBytes < 0) → no range. (toBytes > fromBytes) → closed
// [fromBytes,toBytes); else open-ended.
static std::optional<mediacache::MemberByteRange> rangeFromJni(jlong fromBytes, jlong toBytes) {
    if (fromBytes < 0) return std::nullopt;
    mediacache::MemberByteRange r;
    r.fromBytes = fromBytes;
    if (toBytes > fromBytes) { r.toBytes = toBytes; r.hasToBytes = true; }
    return r;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_compositeWriteMember(
        JNIEnv* env, jobject, jlong ptr, jstring parentCacheKey, jstring memberId,
        jbyteArray data, jlong ttlSec) {
    auto* cache = toCache(ptr);
    jsize len = data ? env->GetArrayLength(data) : 0;
    jbyte* p = data ? env->GetByteArrayElements(data, nullptr) : nullptr;
    cache->compositeStore().writeMember(
        jstringToString(env, parentCacheKey), jstringToString(env, memberId),
        reinterpret_cast<const uint8_t*>(p), static_cast<size_t>(len), ttlSec);
    if (p) env->ReleaseByteArrayElements(data, p, JNI_ABORT);
}

JNIEXPORT jbyteArray JNICALL
Java_dev_mediacache_NativeBridge_compositeReadMember(
        JNIEnv* env, jobject, jlong ptr, jstring parentCacheKey, jstring memberId) {
    auto* cache = toCache(ptr);
    auto bytes = cache->compositeStore().readMember(
        jstringToString(env, parentCacheKey), jstringToString(env, memberId));
    if (!bytes) return nullptr;
    return bytesToJava(env, *bytes);
}

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_NativeBridge_compositeHasMember(
        JNIEnv* env, jobject, jlong ptr, jstring parentCacheKey, jstring memberId) {
    auto* cache = toCache(ptr);
    return static_cast<jboolean>(cache->compositeStore().hasMember(
        jstringToString(env, parentCacheKey), jstringToString(env, memberId)));
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_compositeListMembers(
        JNIEnv* env, jobject, jlong ptr, jstring parentCacheKey) {
    auto* cache = toCache(ptr);
    auto members = cache->compositeStore().listMembers(jstringToString(env, parentCacheKey));
    nlohmann::json arr = nlohmann::json::array();
    for (const auto& m : members) {
        arr.push_back({{"id", m.id}, {"offset", m.offset},
                       {"len", m.len}, {"present", m.present}});
    }
    std::string str = arr.dump();
    return env->NewStringUTF(str.c_str());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_compositeEvictMember(
        JNIEnv* env, jobject, jlong ptr, jstring parentCacheKey, jstring memberId) {
    auto* cache = toCache(ptr);
    cache->compositeStore().evictMember(
        jstringToString(env, parentCacheKey), jstringToString(env, memberId));
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_compositeByteRangeMemberId(
        JNIEnv* env, jobject, jstring url, jlong start, jlong end) {
    auto id = mediacache::CompositeStore::byteRangeMemberId(
        jstringToString(env, url), start, end);
    return env->NewStringUTF(id.c_str());
}

// ── Composite Layer-1 offset chunks (mirror of mc_composite_*_chunk) ──────
// Opt-in byte read/write into a composite entry's offset-addressed RangeStore.
// Bytes only cross the JNI boundary here (the control-plane path stays native).

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_compositeWriteChunk(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jlong offset,
        jbyteArray data) {
    auto* cache = toCache(ptr);
    if (!data || offset < 0) return;
    jsize len = env->GetArrayLength(data);
    if (len <= 0) return;
    jbyte* p = env->GetByteArrayElements(data, nullptr);
    auto k = jstringToString(env, cacheKey);
    cache->rangeStore().writeRange(k, offset,
        reinterpret_cast<const uint8_t*>(p), static_cast<size_t>(len));
    cache->rangeStore().persistIndex(k);
    env->ReleaseByteArrayElements(data, p, JNI_ABORT);
}

JNIEXPORT jbyteArray JNICALL
Java_dev_mediacache_NativeBridge_compositeReadChunk(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jlong offset,
        jlong length) {
    auto* cache = toCache(ptr);
    if (offset < 0 || length <= 0) return nullptr;
    // Non-blocking present-or-null read (matches mc_composite_read_chunk).
    auto bytes = cache->rangeStore().readRange(
        jstringToString(env, cacheKey), offset, offset + length);
    if (!bytes) return nullptr;
    return bytesToJava(env, *bytes);
}

JNIEXPORT jlongArray JNICALL
Java_dev_mediacache_NativeBridge_compositeGetRanges(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey) {
    auto* cache = toCache(ptr);
    auto ranges = cache->getBufferedRanges(jstringToString(env, cacheKey));
    jlongArray out = env->NewLongArray(static_cast<jsize>(ranges.size() * 2));
    if (!ranges.empty()) {
        std::vector<jlong> flat;
        flat.reserve(ranges.size() * 2);
        for (const auto& r : ranges) { flat.push_back(r.fromBytes); flat.push_back(r.toBytes); }
        env->SetLongArrayRegion(out, 0, static_cast<jsize>(flat.size()), flat.data());
    }
    return out;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_compositeEvictChunk(
        JNIEnv* env, jobject, jlong ptr, jstring cacheKey, jlong offset,
        jlong length) {
    auto* cache = toCache(ptr);
    if (offset < 0 || length <= 0) return;
    auto k = jstringToString(env, cacheKey);
    cache->rangeStore().deleteRange(k, offset, offset + length);
    cache->rangeStore().persistIndex(k);
}

// --- VideoMemberStore handle (registry id, returned to Kotlin as Long) ---
//
// Kotlin holds an id rather than a pointer: a player releases its store on the
// main thread while ExoPlayer loader threads are still inside fetchThrough.
// Each call holds its own reference, so the store is freed when the last call
// returns, and a call on a destroyed id finds nothing.

struct VideoMemberHandle {
    std::unique_ptr<mediacache::VideoMemberStore> store;
    jobject globalResolver = nullptr;  // retained until the last reference goes

    ~VideoMemberHandle() {
        store.reset();  // its resolver callback uses globalResolver
        if (!globalResolver) return;
        static thread_local JniThreadEnv threadEnv;
        if (JNIEnv* env = threadEnv.get()) env->DeleteGlobalRef(globalResolver);
    }
};

// Never destroyed, so a store Kotlin never closed isn't torn down at process
// exit after the cache it borrows from.
static mediacache::HandleRegistry<VideoMemberHandle>& videoMemberHandles() {
    static auto* registry = new mediacache::HandleRegistry<VideoMemberHandle>();
    return *registry;
}

static std::shared_ptr<VideoMemberHandle> toVideoMember(jlong id) {
    return videoMemberHandles().get(id);
}

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createVideoMemberStore(
        JNIEnv* env, jobject, jlong ptr, jstring strategy, jobject resolver,
        jlong manifestTtl, jlong segmentTtl, jlong keyTtl,
        jobjectArray headerKeys, jobjectArray headerValues,
        jint includeQueryString, jstring cacheKey, jstring videoEvictionMode, jlong chunkSizeBytes,
        jstring format, jlong ttl, jobjectArray tags, jint pinned,
        jint priority, jstring credentials, jstring version, jint ignoreServerHeaders,
        jstring retryConfigJson, jlong connectTimeoutMs, jlong stallTimeoutMs) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);
    auto* cache = toCache(ptr);
    mediacache::VideoMemberStoreConfig cfg;
    cfg.timeouts = timeoutsFromJni(connectTimeoutMs, stallTimeoutMs);
    cfg.strategy = jstringToString(env, strategy);
    cfg.manifestTtl = manifestTtl;
    cfg.segmentTtl = segmentTtl;
    cfg.keyTtl = keyTtl;
    cfg.headers = headersFromJava(env, headerKeys, headerValues);
    cfg.includeQueryString = includeQueryString != 0;
    if (cacheKey) {
        auto ck = jstringToString(env, cacheKey);
        if (!ck.empty()) cfg.cacheKey = ck;
    }
    // Adaptive members are always segment-stored - the manifest has already
    // split them - so only the eviction unit crosses over.
    cfg.storageMode = mediacache::VideoStorageMode::Segmented;
    cfg.videoEvictionMode = videoShapeFromWire(jstringToString(env, videoEvictionMode));
    cfg.segmentSize = chunkSizeBytes;
    if (format) cfg.format = jstringToString(env, format);

    // Parent-entry request defaults (mirror the get path).
    //
    // Straight through, like manifestTtl/segmentTtl/keyTtl above: Kotlin has
    // already encoded the absent case as `-1` (`config.ttl ?: -1L`), so the
    // three states arrive distinguishable and a `> 0` test here would fold
    // `0` - "expire immediately" - back into "no TTL set, use server headers".
    cfg.ttl = ttl;
    if (tags) {
        int tagCount = env->GetArrayLength(tags);
        for (int i = 0; i < tagCount; ++i) {
            auto jTag = (jstring)env->GetObjectArrayElement(tags, i);
            if (jTag) cfg.tags.push_back(jstringToString(env, jTag));
        }
    }
    cfg.pinned = pinned != 0;
    if (priority >= 0 && priority <= 3) {
        cfg.priority = static_cast<mediacache::DownloadPriority>(priority);
        cfg.prioritySet = true;
    }
    if (credentials) cfg.credentials = jstringToString(env, credentials);
    if (version) cfg.version = jstringToString(env, version);
    cfg.ignoreServerHeadersTri = (ignoreServerHeaders != 0) ? 1 : -1;
    if (retryConfigJson) {
        auto js = jstringToString(env, retryConfigJson);
        if (!js.empty()) {
            mediacache::RetryPolicy merged = cache->retryPolicy();
            if (mediacache::parseRetryPolicyJson(std::string_view(js), merged)) {
                cfg.retry = merged;
            }
        }
    }

    jobject globalResolver = nullptr;
    if (resolver) {
        globalResolver = env->NewGlobalRef(resolver);
        JavaVM* jvm = g_jvm;
        cfg.resolveSignedUrl =
            [jvm, globalResolver](const std::string& cacheKey) -> mediacache::SignedUrlResult {
                return callJavaResolver(jvm, globalResolver, cacheKey);
            };
    }
    // else: leave empty - createVideoMemberStore inherits the cache-level resolver.

    auto handle = std::make_shared<VideoMemberHandle>();
    handle->store = cache->createVideoMemberStore(std::move(cfg));
    handle->globalResolver = globalResolver;
    return static_cast<jlong>(videoMemberHandles().add(std::move(handle)));
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroyVideoMemberStore(
        JNIEnv*, jobject, jlong storePtr) {
    videoMemberHandles().release(storePtr);
}

// Warm a SECTION of an HLS/DASH video into the store's single composite entry.
// Returns an int[2] = {membersWarmed, membersFailed}.
JNIEXPORT jintArray JNICALL
Java_dev_mediacache_NativeBridge_warmVideoSection(
        JNIEnv* env, jobject, jlong cachePtr, jlong storePtr, jstring url,
        jdouble fromSeconds, jdouble toSeconds, jint variantPreference,
        jlong maxBitrate) {
    jint out[2] = {0, 0};
    auto* cache = toCache(cachePtr);
    auto h = toVideoMember(storePtr);
    if (cache && h && url) {
        mediacache::MediaCache::VariantSelector sel;
        switch (variantPreference) {
            case 1:
                sel.preference =
                    mediacache::MediaCache::VariantPreference::Lowest;
                break;
            case 2:
                sel.preference =
                    mediacache::MediaCache::VariantPreference::BitrateCap;
                sel.maxBitrate = maxBitrate;
                break;
            default:
                sel.preference =
                    mediacache::MediaCache::VariantPreference::Highest;
                break;
        }
        auto r = cache->warmVideoSection(*h->store, jstringToString(env, url),
                                         fromSeconds, toSeconds, sel);
        out[0] = r.membersWarmed;
        out[1] = r.membersFailed;
    }
    jintArray arr = env->NewIntArray(2);
    env->SetIntArrayRegion(arr, 0, 2, out);
    return arr;
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_videoMemberNote(
        JNIEnv* env, jobject, jlong storePtr, jstring url, jboolean isManifest) {
    auto h = toVideoMember(storePtr);
    if (!h) return;
    h->store->note(jstringToString(env, url), isManifest != 0);
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_videoMemberParentCacheKey(
        JNIEnv* env, jobject, jlong storePtr) {
    auto h = toVideoMember(storePtr);
    return env->NewStringUTF(h ? h->store->parentCacheKey().c_str() : "");
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_videoMemberId(
        JNIEnv* env, jobject, jlong storePtr, jstring url,
        jlong fromBytes, jlong toBytes) {
    auto h = toVideoMember(storePtr);
    if (!h) return env->NewStringUTF("");
    auto id = h->store->memberId(
        jstringToString(env, url), rangeFromJni(fromBytes, toBytes));
    return env->NewStringUTF(id.c_str());
}

JNIEXPORT jbyteArray JNICALL
Java_dev_mediacache_NativeBridge_videoMemberRead(
        JNIEnv* env, jobject, jlong storePtr, jstring url,
        jlong fromBytes, jlong toBytes) {
    auto h = toVideoMember(storePtr);
    if (!h) return nullptr;
    auto bytes = h->store->read(
        jstringToString(env, url), rangeFromJni(fromBytes, toBytes));
    if (!bytes) return nullptr;
    return bytesToJava(env, *bytes);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_videoMemberWrite(
        JNIEnv* env, jobject, jlong storePtr, jstring url, jbyteArray data,
        jint kind, jlong fromBytes, jlong toBytes) {
    auto h = toVideoMember(storePtr);
    if (!h) return;
    jsize len = data ? env->GetArrayLength(data) : 0;
    jbyte* p = data ? env->GetByteArrayElements(data, nullptr) : nullptr;
    h->store->write(
        jstringToString(env, url), reinterpret_cast<const uint8_t*>(p),
        static_cast<size_t>(len), static_cast<mediacache::MemberKind>(kind),
        rangeFromJni(fromBytes, toBytes));
    if (p) env->ReleaseByteArrayElements(data, p, JNI_ABORT);
}

// Returns null on a cache-only miss / network error (mirrors C-API -1).
JNIEXPORT jbyteArray JNICALL
Java_dev_mediacache_NativeBridge_videoMemberFetchThrough(
        JNIEnv* env, jobject, jlong storePtr, jstring url, jint kind,
        jlong fromBytes, jlong toBytes) {
    if (!g_jvm) env->GetJavaVM(&g_jvm);
    auto h = toVideoMember(storePtr);
    if (!h) return nullptr;
    mediacache::MemberFetchOptions opts;
    opts.range = rangeFromJni(fromBytes, toBytes);
    try {
        auto bytes = h->store->fetchThrough(
            jstringToString(env, url), static_cast<mediacache::MemberKind>(kind), opts);
        return bytesToJava(env, bytes);
    } catch (const std::exception&) {
        return nullptr;
    }
}

JNIEXPORT jstring JNICALL
Java_dev_mediacache_NativeBridge_videoMemberSignUrl(
        JNIEnv* env, jobject, jlong storePtr, jstring url, jboolean forceRefresh) {
    auto h = toVideoMember(storePtr);
    if (!h) return url;
    auto s = h->store->signUrl(
        jstringToString(env, url), forceRefresh != 0);
    return env->NewStringUTF(s.c_str());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_videoMemberInvalidateSignedUrl(
        JNIEnv* env, jobject, jlong storePtr, jstring url) {
    auto h = toVideoMember(storePtr);
    if (!h) return;
    h->store->invalidateSignedUrl(jstringToString(env, url));
}

}  // extern "C"
