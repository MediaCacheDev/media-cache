#include "platform_http_okhttp.h"
#include "jni_throwable.h"
#include <vector>

#define LOG_TAG "OkHttpPlatformHttp"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

static constexpr int STREAM_CHUNK_SIZE = 65536;

namespace mediacache {

OkHttpPlatformHttp::OkHttpPlatformHttp(JavaVM* jvm, jobject httpExecutor)
    : jvm_(jvm), httpExecutor_(nullptr) {
    JNIEnv* env = getEnv();
    if (env && httpExecutor) {
        httpExecutor_ = env->NewGlobalRef(httpExecutor);
    }
}

OkHttpPlatformHttp::~OkHttpPlatformHttp() {
    JNIEnv* env = getEnv();
    if (env && httpExecutor_) {
        env->DeleteGlobalRef(httpExecutor_);
        httpExecutor_ = nullptr;
    }
}

// --- Shared JNI helpers ---

jobject OkHttpPlatformHttp::buildJniHeaders(JNIEnv* env,
    const std::unordered_map<std::string, std::string>& headers) {
    jclass mapCls = env->FindClass("java/util/HashMap");
    jmethodID mapInit = env->GetMethodID(mapCls, "<init>", "()V");
    jmethodID mapPut = env->GetMethodID(mapCls, "put",
        "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;");
    jobject jHeaders = env->NewObject(mapCls, mapInit);
    for (const auto& [k, v] : headers) {
        jstring jk = env->NewStringUTF(k.c_str());
        jstring jv = env->NewStringUTF(v.c_str());
        env->CallObjectMethod(jHeaders, mapPut, jk, jv);
        env->DeleteLocalRef(jk);
        env->DeleteLocalRef(jv);
    }
    env->DeleteLocalRef(mapCls);
    return jHeaders;
}

std::unordered_map<std::string, std::string> OkHttpPlatformHttp::parseJniHeaders(
    JNIEnv* env, jobject jMap) {
    std::unordered_map<std::string, std::string> result;
    if (!jMap) return result;

    jclass mapCls = env->GetObjectClass(jMap);
    jmethodID entrySetMethod = env->GetMethodID(mapCls, "entrySet", "()Ljava/util/Set;");
    jobject entrySet = env->CallObjectMethod(jMap, entrySetMethod);

    jclass setCls = env->GetObjectClass(entrySet);
    jmethodID iteratorMethod = env->GetMethodID(setCls, "iterator", "()Ljava/util/Iterator;");
    jobject iterator = env->CallObjectMethod(entrySet, iteratorMethod);

    jclass iterCls = env->GetObjectClass(iterator);
    jmethodID hasNextMethod = env->GetMethodID(iterCls, "hasNext", "()Z");
    jmethodID nextMethod = env->GetMethodID(iterCls, "next", "()Ljava/lang/Object;");

    jclass entryCls = env->FindClass("java/util/Map$Entry");
    jmethodID getKeyMethod = env->GetMethodID(entryCls, "getKey", "()Ljava/lang/Object;");
    jmethodID getValueMethod = env->GetMethodID(entryCls, "getValue", "()Ljava/lang/Object;");

    while (env->CallBooleanMethod(iterator, hasNextMethod)) {
        jobject entry = env->CallObjectMethod(iterator, nextMethod);
        auto jk = static_cast<jstring>(env->CallObjectMethod(entry, getKeyMethod));
        auto jv = static_cast<jstring>(env->CallObjectMethod(entry, getValueMethod));
        const char* kChars = env->GetStringUTFChars(jk, nullptr);
        const char* vChars = env->GetStringUTFChars(jv, nullptr);
        result[kChars] = vChars;
        env->ReleaseStringUTFChars(jk, kChars);
        env->ReleaseStringUTFChars(jv, vChars);
        env->DeleteLocalRef(entry);
        env->DeleteLocalRef(jk);
        env->DeleteLocalRef(jv);
    }

    env->DeleteLocalRef(iterCls);
    env->DeleteLocalRef(iterator);
    env->DeleteLocalRef(setCls);
    env->DeleteLocalRef(entrySet);
    env->DeleteLocalRef(mapCls);
    env->DeleteLocalRef(entryCls);
    return result;
}

// --- execute(): full body in memory (used for small requests like cache.get on images) ---

HttpResponse OkHttpPlatformHttp::execute(const HttpRequest& request) {
    JNIEnv* env = getEnv();
    if (!env || !httpExecutor_) {
        return HttpResponse{0, {}, {}, "JNI environment not available"};
    }

    jclass cls = env->GetObjectClass(httpExecutor_);
    jmethodID execMethod = env->GetMethodID(cls, "execute",
        "(Ljava/lang/String;Ljava/lang/String;Ljava/util/Map;JJ)[Ljava/lang/Object;");
    if (!execMethod) {
        env->DeleteLocalRef(cls);
        return HttpResponse{0, {}, {}, "HttpExecutor.execute method not found"};
    }

    jstring jUrl = env->NewStringUTF(request.url.c_str());
    jstring jMethod = env->NewStringUTF(request.method.c_str());
    jobject jHeaders = buildJniHeaders(env, request.headers);

    jobjectArray resultArr = static_cast<jobjectArray>(
        env->CallObjectMethod(httpExecutor_, execMethod, jUrl, jMethod, jHeaders,
                              static_cast<jlong>(request.connectTimeoutMs),
                              static_cast<jlong>(request.stallTimeoutMs)));

    HttpResponse response;

    if (env->ExceptionCheck()) {
        // The detail travels with the result rather than only to logcat: this
        // string becomes the error the caller sees and the one the retry
        // machinery classifies on, and "Java exception" classifies as nothing.
        response.error = "HTTP execute failed: " + mediacache::jni::takePendingException(env);
    } else if (resultArr) {
        jobject statusObj = env->GetObjectArrayElement(resultArr, 0);
        jclass intCls = env->FindClass("java/lang/Integer");
        jmethodID intVal = env->GetMethodID(intCls, "intValue", "()I");
        response.statusCode = env->CallIntMethod(statusObj, intVal);
        env->DeleteLocalRef(statusObj);
        env->DeleteLocalRef(intCls);

        jobject respHeadersObj = env->GetObjectArrayElement(resultArr, 1);
        response.headers = parseJniHeaders(env, respHeadersObj);
        if (respHeadersObj) env->DeleteLocalRef(respHeadersObj);

        auto bodyArr = static_cast<jbyteArray>(env->GetObjectArrayElement(resultArr, 2));
        if (bodyArr) {
            jsize bodyLen = env->GetArrayLength(bodyArr);
            response.body.resize(bodyLen);
            env->GetByteArrayRegion(bodyArr, 0, bodyLen,
                reinterpret_cast<jbyte*>(response.body.data()));
            env->DeleteLocalRef(bodyArr);
        }

        auto errorStr = static_cast<jstring>(env->GetObjectArrayElement(resultArr, 3));
        if (errorStr) {
            const char* errChars = env->GetStringUTFChars(errorStr, nullptr);
            response.error = errChars;
            env->ReleaseStringUTFChars(errorStr, errChars);
            env->DeleteLocalRef(errorStr);
        }

        env->DeleteLocalRef(resultArr);
    }

    env->DeleteLocalRef(jUrl);
    env->DeleteLocalRef(jMethod);
    env->DeleteLocalRef(jHeaders);
    env->DeleteLocalRef(cls);

    return response;
}

// --- executeStreaming(): pull-based chunk streaming, never holds full body ---

void OkHttpPlatformHttp::executeStreaming(const HttpRequest& request,
    std::function<void(const uint8_t*, size_t)> onChunk,
    std::function<void(const HttpResponse&)> onComplete,
    HeadersCallback onHeaders) {

    JNIEnv* env = getEnv();
    if (!env || !httpExecutor_) {
        if (onComplete) {
            onComplete(HttpResponse{0, {}, {}, "JNI environment not available"});
        }
        return;
    }

    jclass cls = env->GetObjectClass(httpExecutor_);

    // 1. Open the stream - get status, headers, streamId without reading body
    jmethodID openMethod = env->GetMethodID(cls, "openStream",
        "(Ljava/lang/String;Ljava/lang/String;Ljava/util/Map;JJ)[Ljava/lang/Object;");
    if (!openMethod) {
        env->DeleteLocalRef(cls);
        if (onComplete) {
            onComplete(HttpResponse{0, {}, {}, "openStream method not found"});
        }
        return;
    }

    jstring jUrl = env->NewStringUTF(request.url.c_str());
    jstring jMethod = env->NewStringUTF(request.method.c_str());
    jobject jHeaders = buildJniHeaders(env, request.headers);

    jobjectArray openResult = static_cast<jobjectArray>(
        env->CallObjectMethod(httpExecutor_, openMethod, jUrl, jMethod, jHeaders,
                              static_cast<jlong>(request.connectTimeoutMs),
                              static_cast<jlong>(request.stallTimeoutMs)));

    env->DeleteLocalRef(jUrl);
    env->DeleteLocalRef(jMethod);
    env->DeleteLocalRef(jHeaders);

    if (env->ExceptionCheck()) {
        const std::string detail = mediacache::jni::takePendingException(env);
        env->DeleteLocalRef(cls);
        if (onComplete) {
            onComplete(HttpResponse{0, {}, {}, "openStream failed: " + detail});
        }
        return;
    }

    if (!openResult) {
        env->DeleteLocalRef(cls);
        if (onComplete) {
            onComplete(HttpResponse{0, {}, {}, "openStream returned null"});
        }
        return;
    }

    // Parse openStream result: [Integer status, Map headers, Long contentLength, Long streamId, String error]
    HttpResponse response;

    jclass intCls = env->FindClass("java/lang/Integer");
    jmethodID intVal = env->GetMethodID(intCls, "intValue", "()I");
    jclass longCls = env->FindClass("java/lang/Long");
    jmethodID longVal = env->GetMethodID(longCls, "longValue", "()J");

    jobject statusObj = env->GetObjectArrayElement(openResult, 0);
    response.statusCode = env->CallIntMethod(statusObj, intVal);
    env->DeleteLocalRef(statusObj);

    jobject headersObj = env->GetObjectArrayElement(openResult, 1);
    response.headers = parseJniHeaders(env, headersObj);
    if (headersObj) env->DeleteLocalRef(headersObj);

    jobject contentLenObj = env->GetObjectArrayElement(openResult, 2);
    env->DeleteLocalRef(contentLenObj);

    jobject streamIdObj = env->GetObjectArrayElement(openResult, 3);
    jlong streamId = env->CallLongMethod(streamIdObj, longVal);
    env->DeleteLocalRef(streamIdObj);

    auto errorObj = static_cast<jstring>(env->GetObjectArrayElement(openResult, 4));
    if (errorObj) {
        const char* errChars = env->GetStringUTFChars(errorObj, nullptr);
        response.error = errChars;
        env->ReleaseStringUTFChars(errorObj, errChars);
        env->DeleteLocalRef(errorObj);
    }

    env->DeleteLocalRef(openResult);
    env->DeleteLocalRef(intCls);
    env->DeleteLocalRef(longCls);

    if (streamId == 0 || !response.error.empty()) {
        env->DeleteLocalRef(cls);
        if (onComplete) {
            onComplete(response);
        }
        return;
    }

    // Report the real status up-front for every response so the
    // DownloadManager's write gate can reject a non-2xx error body. (Body
    // chunks below are already only read for 2xx, so this is belt-and-braces.)
    if (onHeaders) {
        onHeaders(response.statusCode, response.headers);
    }

    // 2. Read chunks in a loop - each chunk goes directly to onChunk callback
    std::string streamError;
    if (response.statusCode == 200 || response.statusCode == 206) {
        jmethodID readMethod = env->GetMethodID(cls, "readChunk", "(JI)[B");

        if (readMethod) {
            while (true) {
                auto chunkArr = static_cast<jbyteArray>(
                    env->CallObjectMethod(httpExecutor_, readMethod, streamId, (jint)STREAM_CHUNK_SIZE));

                if (env->ExceptionCheck()) {
                    // A body that stops early otherwise completes as if it had
                    // finished, and a truncated file gets cached as a whole one.
                    streamError = "readChunk failed: " + mediacache::jni::takePendingException(env);
                    break;
                }

                if (!chunkArr) break;

                jsize chunkLen = env->GetArrayLength(chunkArr);
                if (chunkLen == 0) {
                    env->DeleteLocalRef(chunkArr);
                    break;
                }

                jbyte* chunkData = env->GetByteArrayElements(chunkArr, nullptr);
                if (onChunk) {
                    onChunk(reinterpret_cast<const uint8_t*>(chunkData),
                            static_cast<size_t>(chunkLen));
                }
                env->ReleaseByteArrayElements(chunkArr, chunkData, JNI_ABORT);
                env->DeleteLocalRef(chunkArr);
            }
        }
    }

    // 3. Close the stream
    jmethodID closeMethod = env->GetMethodID(cls, "closeStream", "(J)V");
    if (closeMethod) {
        env->CallVoidMethod(httpExecutor_, closeMethod, streamId);
    }

    env->DeleteLocalRef(cls);

    // 4. Complete - response.body stays empty, all data was streamed via onChunk
    if (!streamError.empty() && response.error.empty()) response.error = streamError;
    if (onComplete) {
        onComplete(response);
    }
}

void OkHttpPlatformHttp::cancel(const std::string& url) {
    JNIEnv* env = getEnv();
    if (!env || !httpExecutor_) return;

    jclass cls = env->GetObjectClass(httpExecutor_);
    jmethodID cancelMethod = env->GetMethodID(cls, "cancel", "(Ljava/lang/String;)V");
    if (cancelMethod) {
        jstring jUrl = env->NewStringUTF(url.c_str());
        env->CallVoidMethod(httpExecutor_, cancelMethod, jUrl);
        env->DeleteLocalRef(jUrl);
    }
    env->DeleteLocalRef(cls);
}

JNIEnv* OkHttpPlatformHttp::getEnv() {
    JNIEnv* env = nullptr;
    if (!jvm_) return nullptr;
    int status = jvm_->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6);
    if (status == JNI_EDETACHED) {
        if (jvm_->AttachCurrentThread(&env, nullptr) != JNI_OK) {
            LOGE("Failed to attach thread to JVM");
            return nullptr;
        }
    }
    return env;
}

}  // namespace mediacache

extern "C" {

JNIEXPORT jlong JNICALL
Java_dev_mediacache_NativeBridge_createOkHttpPlatformHttp(JNIEnv* env, jobject, jobject httpExecutor) {
    JavaVM* jvm = nullptr;
    env->GetJavaVM(&jvm);
    auto* http = new mediacache::OkHttpPlatformHttp(jvm, httpExecutor);
    return reinterpret_cast<jlong>(http);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_NativeBridge_destroyOkHttpPlatformHttp(JNIEnv*, jobject, jlong ptr) {
    delete reinterpret_cast<mediacache::OkHttpPlatformHttp*>(ptr);
}

}  // extern "C"
