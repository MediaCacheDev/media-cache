#pragma once
#include <mediacache/platform_http.h>
#include <jni.h>
#include <string>
#include <functional>
#include <unordered_map>
#include <android/log.h>

namespace mediacache {

class OkHttpPlatformHttp : public PlatformHttp {
public:
    OkHttpPlatformHttp(JavaVM* jvm, jobject httpExecutor);
    ~OkHttpPlatformHttp() override;

    OkHttpPlatformHttp(const OkHttpPlatformHttp&) = delete;
    OkHttpPlatformHttp& operator=(const OkHttpPlatformHttp&) = delete;

    HttpResponse execute(const HttpRequest& request) override;
    void executeStreaming(const HttpRequest& request,
                         std::function<void(const uint8_t*, size_t)> onChunk,
                         std::function<void(const HttpResponse&)> onComplete,
                         HeadersCallback onHeaders = nullptr) override;
    void cancel(const std::string& url) override;

private:
    JavaVM* jvm_;
    jobject httpExecutor_;

    JNIEnv* getEnv();
    jobject buildJniHeaders(JNIEnv* env, const std::unordered_map<std::string, std::string>& headers);
    std::unordered_map<std::string, std::string> parseJniHeaders(JNIEnv* env, jobject jMap);
};

}  // namespace mediacache
