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
    JNIEnv* env, jobject thiz, jlong runtimePtr,
    jstring cacheDir, jstring filesDir, jstring documentsDir,
    jobject httpExecutor)
{
    auto* rt = reinterpret_cast<facebook::jsi::Runtime*>(runtimePtr);
    if (!rt) {
        LOGE("JSI runtime is null");
        return;
    }

    const char* cacheDirChars = env->GetStringUTFChars(cacheDir, nullptr);
    std::string cacheDirStr(cacheDirChars);
    env->ReleaseStringUTFChars(cacheDir, cacheDirChars);

    const char* filesDirChars = env->GetStringUTFChars(filesDir, nullptr);
    std::string filesDirStr(filesDirChars);
    env->ReleaseStringUTFChars(filesDir, filesDirChars);

    const char* docsDirChars = env->GetStringUTFChars(documentsDir, nullptr);
    std::string docsDirStr(docsDirChars);
    env->ReleaseStringUTFChars(documentsDir, docsDirChars);

    JavaVM* jvm = nullptr;
    env->GetJavaVM(&jvm);

    auto http = std::shared_ptr<mediacache::PlatformHttp>(
        new mediacache::OkHttpPlatformHttp(jvm, httpExecutor));

    mediacachern::PathResolver resolver =
        [cacheDirStr, filesDirStr, docsDirStr](
            const std::string& name, const std::string& location) -> std::string {
        std::string base;
        if (location == "files") base = filesDirStr;
        else if (location == "documents") base = docsDirStr;
        else base = cacheDirStr;
        return base + "/" + name;
    };

    mediacachern::installMediaCacheFactory(*rt, std::move(resolver), std::move(http));
    LOGI("JSI MediaCache factory installed");
}
