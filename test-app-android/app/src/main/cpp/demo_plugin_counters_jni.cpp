// Thin JNI wrapper around the C API exposed by tester-plugins/demo_plugins.h.
// Kept inside the same tester_plugins.so so the Kotlin test code can query
// hook invocation counts without routing through a separate native module.

#include <jni.h>

#include "demo_plugins.h"

extern "C" {

JNIEXPORT jboolean JNICALL
Java_com_mediacache_demo_android_DemoPluginCounters_nativePluginsLoaded(JNIEnv*, jclass) {
    return mc_demo_plugins_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_com_mediacache_demo_android_DemoPluginCounters_nativeGetCounter(
    JNIEnv* env, jclass, jstring hookName) {
    if (hookName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(hookName, nullptr);
    int n = mc_demo_get_counter(utf);
    env->ReleaseStringUTFChars(hookName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_com_mediacache_demo_android_DemoPluginCounters_nativeResetCounters(JNIEnv*, jclass) {
    mc_demo_reset_counters();
}

}  // extern "C"
