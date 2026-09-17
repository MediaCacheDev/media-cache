#pragma once

#include <jni.h>

#include <string>

namespace mediacache::jni {

/**
 * Clears a pending Java exception and returns what it said.
 *
 * JNI leaves a thrown exception pending on the thread, and every subsequent JNI
 * call is undefined until it is cleared - which is why the surrounding code
 * clears it. The part worth keeping is the message: without this, an app
 * callback that throws produces a cache that silently does less than it was
 * asked to, and nothing anywhere says why.
 *
 * Returns an empty string when no exception is pending, so callers can use it
 * as both the check and the description.
 */
inline std::string takePendingException(JNIEnv* env) {
    if (env == nullptr || env->ExceptionCheck() == JNI_FALSE) return {};

    jthrowable thrown = env->ExceptionOccurred();
    // Must come before any other JNI call on this thread.
    env->ExceptionClear();
    if (thrown == nullptr) return "unknown Java exception";

    std::string description = "Java exception";
    jclass throwableClass = env->GetObjectClass(thrown);
    if (throwableClass != nullptr) {
        jmethodID toString =
            env->GetMethodID(throwableClass, "toString", "()Ljava/lang/String;");
        if (toString != nullptr) {
            auto text = static_cast<jstring>(env->CallObjectMethod(thrown, toString));
            // toString() throwing would be perverse, but a pending exception
            // here would poison every call after it.
            if (env->ExceptionCheck() != JNI_FALSE) {
                env->ExceptionClear();
            } else if (text != nullptr) {
                const char* chars = env->GetStringUTFChars(text, nullptr);
                if (chars != nullptr) {
                    description.assign(chars);
                    env->ReleaseStringUTFChars(text, chars);
                }
            }
            if (text != nullptr) env->DeleteLocalRef(text);
        }
        env->DeleteLocalRef(throwableClass);
    }
    env->DeleteLocalRef(thrown);
    return description;
}

}  // namespace mediacache::jni
