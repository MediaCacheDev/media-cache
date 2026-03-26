#include <jni.h>
#include <dlfcn.h>
#include <android/log.h>
#include <mediacache/mediacache.h>
#include <cstring>
#include <mutex>

#define TAG "CachedVideoPlayerJNI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, TAG, __VA_ARGS__)

// Function pointers resolved at runtime from the already-loaded libmediacache.so
static mc_session_t (*fn_create_session)(mc_cache_t, const char*, const char*, int) = nullptr;
static void (*fn_destroy_session)(mc_session_t) = nullptr;
static int (*fn_read_blocking)(mc_cache_t, const char*, int64_t, int64_t, uint8_t*, size_t) = nullptr;
static void (*fn_request_range)(mc_session_t, int64_t, int64_t) = nullptr;
static void (*fn_session_player_idle)(mc_session_t) = nullptr;
static int64_t (*fn_get_total_size)(mc_cache_t, const char*) = nullptr;
static int (*fn_get_buffered_ranges)(mc_cache_t, const char*, int64_t*, int) = nullptr;
static int64_t (*fn_get_cached_bytes)(mc_cache_t, const char*) = nullptr;

static std::once_flag g_resolve_flag;

static void resolveSymbols() {
    std::call_once(g_resolve_flag, [] {
        void* lib = dlopen("libmediacache.so", RTLD_NOLOAD | RTLD_NOW);
        if (!lib) {
            lib = dlopen("libmediacache.so", RTLD_NOW);
        }
        if (!lib) {
            LOGE("dlopen libmediacache.so failed: %s", dlerror());
            return;
        }
        fn_create_session = (decltype(fn_create_session))dlsym(lib, "mc_create_session");
        fn_destroy_session = (decltype(fn_destroy_session))dlsym(lib, "mc_destroy_session");
        fn_read_blocking = (decltype(fn_read_blocking))dlsym(lib, "mc_read_blocking");
        fn_request_range = (decltype(fn_request_range))dlsym(lib, "mc_request_range");
        fn_session_player_idle = (decltype(fn_session_player_idle))dlsym(lib, "mc_session_player_idle");
        fn_get_total_size = (decltype(fn_get_total_size))dlsym(lib, "mc_get_total_size");
        fn_get_buffered_ranges = (decltype(fn_get_buffered_ranges))dlsym(lib, "mc_get_buffered_ranges");

        // mc_get_cached_bytes is not in the C API — we compute from buffered ranges
        fn_get_cached_bytes = nullptr;

        LOGI("symbols resolved: session=%p read=%p range=%p idle=%p total=%p ranges=%p",
             fn_create_session, fn_read_blocking, fn_request_range,
             fn_session_player_idle, fn_get_total_size, fn_get_buffered_ranges);
    });
}

static std::string jstringToString(JNIEnv* env, jstring str) {
    if (!str) return "";
    const char* chars = env->GetStringUTFChars(str, nullptr);
    std::string result(chars);
    env->ReleaseStringUTFChars(str, chars);
    return result;
}

extern "C" {

JNIEXPORT jlong JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_createSession(
        JNIEnv* env, jobject, jlong cachePtr, jstring key, jstring url, jint strategy) {
    resolveSymbols();
    if (!fn_create_session) return 0;
    auto k = jstringToString(env, key);
    auto u = jstringToString(env, url);
    return reinterpret_cast<jlong>(fn_create_session(
        reinterpret_cast<mc_cache_t>(cachePtr), k.c_str(), u.c_str(), strategy));
}

JNIEXPORT void JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_destroySession(
        JNIEnv*, jobject, jlong sessionPtr) {
    resolveSymbols();
    if (!fn_destroy_session || sessionPtr == 0) return;
    fn_destroy_session(reinterpret_cast<mc_session_t>(sessionPtr));
}

JNIEXPORT jint JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_readBlocking(
        JNIEnv* env, jobject, jlong cachePtr, jstring key,
        jlong offset, jbyteArray buffer, jint bufferOffset, jint length) {
    resolveSymbols();
    if (!fn_read_blocking) return -1;
    auto k = jstringToString(env, key);
    auto* buf = new uint8_t[length];
    int64_t end = offset + length;
    int result = fn_read_blocking(
        reinterpret_cast<mc_cache_t>(cachePtr), k.c_str(), offset, end, buf, length);
    if (result > 0) {
        env->SetByteArrayRegion(buffer, bufferOffset, result, reinterpret_cast<jbyte*>(buf));
    }
    delete[] buf;
    return result;
}

JNIEXPORT void JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_sessionRequestRange(
        JNIEnv*, jobject, jlong sessionPtr, jlong start, jlong end) {
    resolveSymbols();
    if (!fn_request_range || sessionPtr == 0) return;
    fn_request_range(reinterpret_cast<mc_session_t>(sessionPtr), start, end);
}

JNIEXPORT void JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_sessionPlayerIdle(
        JNIEnv*, jobject, jlong sessionPtr) {
    resolveSymbols();
    if (!fn_session_player_idle || sessionPtr == 0) return;
    fn_session_player_idle(reinterpret_cast<mc_session_t>(sessionPtr));
}

JNIEXPORT jlong JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_getTotalSize(
        JNIEnv* env, jobject, jlong cachePtr, jstring key) {
    resolveSymbols();
    if (!fn_get_total_size) return -1;
    auto k = jstringToString(env, key);
    return fn_get_total_size(reinterpret_cast<mc_cache_t>(cachePtr), k.c_str());
}

JNIEXPORT jlongArray JNICALL
Java_com_mediacache_cached_1video_1player_NativeBridge_getBufferedRanges(
        JNIEnv* env, jobject, jlong cachePtr, jstring key) {
    resolveSymbols();
    if (!fn_get_buffered_ranges) return env->NewLongArray(0);
    auto k = jstringToString(env, key);
    int64_t ranges[512];
    int count = fn_get_buffered_ranges(
        reinterpret_cast<mc_cache_t>(cachePtr), k.c_str(), ranges, 256);
    jlongArray result = env->NewLongArray(count * 2);
    if (count > 0) {
        env->SetLongArrayRegion(result, 0, count * 2, reinterpret_cast<jlong*>(ranges));
    }
    return result;
}

} // extern "C"
