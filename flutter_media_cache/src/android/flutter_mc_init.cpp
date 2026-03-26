#include <jni.h>
#include <android/log.h>
#include <mediacache/mediacache.h>
#include <mediacache/media_cache.h>
#include <mediacache/platform_http.h>
#include "platform_http_okhttp.h"
#include <memory>

#define LOG_TAG "FlutterMediaCache"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

static JavaVM* g_jvm = nullptr;
static jobject g_okhttp_executor = nullptr;

extern "C" {

JNIEXPORT jint JNI_OnLoad(JavaVM* vm, void*) {
    g_jvm = vm;
    LOGI("JNI_OnLoad: JVM cached");
    return JNI_VERSION_1_6;
}

JNIEXPORT void JNICALL
Java_com_mediacache_flutter_1media_1cache_FlutterMediaCachePlugin_nativeRegisterHttpExecutor(
    JNIEnv* env, jclass, jobject executor) {
    if (g_okhttp_executor) {
        env->DeleteGlobalRef(g_okhttp_executor);
        g_okhttp_executor = nullptr;
    }
    if (executor) {
        g_okhttp_executor = env->NewGlobalRef(executor);
        LOGI("OkHttpExecutor registered");
    }
}

mc_cache_t mc_create_with_okhttp(const mc_config_t* config) {
    if (!g_jvm || !g_okhttp_executor) {
        LOGE("mc_create_with_okhttp: JVM or OkHttpExecutor not registered");
        return nullptr;
    }

    mc_config_t patched = *config;
    auto http = std::make_shared<mediacache::OkHttpPlatformHttp>(g_jvm, g_okhttp_executor);
    auto* httpPtr = new std::shared_ptr<mediacache::PlatformHttp>(http);
    patched.http = httpPtr;
    mc_cache_t cache = mc_create(&patched);
    delete httpPtr;
    return cache;
}

}  // extern "C"
