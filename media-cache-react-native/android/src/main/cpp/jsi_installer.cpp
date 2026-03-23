#include <jni.h>
#include <jsi/jsi.h>
#include "MediaCacheHostObject.h"
#include "platform_http_okhttp.h"
#include <android/log.h>
#include <string>

#define LOG_TAG "MediaCacheRN_JSI"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

extern "C" JNIEXPORT void JNICALL
Java_com_mediacache_reactnative_MediaCacheModule_nativeInstallJSI(
    JNIEnv* env, jobject thiz, jlong runtimePtr, jstring basePath,
    jlong maxSizeBytes, jobject httpExecutor)
{
    auto* rt = reinterpret_cast<facebook::jsi::Runtime*>(runtimePtr);
    if (!rt) {
        LOGE("JSI runtime is null");
        return;
    }

    const char* basePathChars = env->GetStringUTFChars(basePath, nullptr);
    std::string basePathStr(basePathChars);
    env->ReleaseStringUTFChars(basePath, basePathChars);

    JavaVM* jvm = nullptr;
    env->GetJavaVM(&jvm);

    auto http = std::shared_ptr<mediacache::PlatformHttp>(
        new mediacache::OkHttpPlatformHttp(jvm, httpExecutor));

    mediacachern::installMediaCache(*rt, basePathStr, maxSizeBytes, std::move(http));
    LOGI("JSI MediaCache installed (basePath=%s, maxSize=%lld)", basePathStr.c_str(), maxSizeBytes);
}
