// Thin JNI wrapper around the C API exposed by tester-plugins/demo_plugins.h
// AND tester-plugins/demo_eviction_policies.h. Kept inside the same
// tester_plugins.so so the Kotlin test code can query both plugin hook
// counters and eviction-policy factory-invocation counters without
// loading a second shared library.

#include <jni.h>

#include "demo_plugins.h"
#include "demo_eviction_policies.h"
#include "demo_strategies.h"
#include "sqlite_adapters_example.h"
#include "xor_fs_adapter_example.h"

extern "C" {

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_android_DemoPluginCounters_nativePluginsLoaded(JNIEnv*, jclass) {
    return mc_demo_plugins_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoPluginCounters_nativeGetCounter(
    JNIEnv* env, jclass, jstring hookName) {
    if (hookName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(hookName, nullptr);
    int n = mc_demo_get_counter(utf);
    env->ReleaseStringUTFChars(hookName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_android_DemoPluginCounters_nativeResetCounters(JNIEnv*, jclass) {
    mc_demo_reset_counters();
}

// ─── Eviction-policy counters ──────────────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_android_DemoEvictionPolicyCounters_nativePoliciesLoaded(
    JNIEnv*, jclass) {
    return mc_demo_policies_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoEvictionPolicyCounters_nativeCreatedCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_policy_created_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoEvictionPolicyCounters_nativeCandidatesCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_policy_candidates_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_android_DemoEvictionPolicyCounters_nativeResetCounters(
    JNIEnv*, jclass) {
    mc_demo_policy_reset_counters();
}

// ─── Cache-strategy counters ───────────────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_android_DemoStrategyCounters_nativeStrategiesLoaded(
    JNIEnv*, jclass) {
    return mc_demo_strategies_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoStrategyCounters_nativeCreatedCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_strategy_created_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoStrategyCounters_nativeHandledCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_strategy_handled_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_android_DemoStrategyCounters_nativeResetCounters(
    JNIEnv*, jclass) {
    mc_demo_strategy_reset_counters();
}

// ─── Example SQLite-adapter counters ───────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_android_DemoSqliteAdapterCounters_nativeLoaded(
    JNIEnv*, jclass) {
    return mc_sqlite_example_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoSqliteAdapterCounters_nativeIndexCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_sqlite_example_index_created_count());
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoSqliteAdapterCounters_nativeStorageCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_sqlite_example_storage_created_count());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_android_DemoSqliteAdapterCounters_nativeResetCounters(
    JNIEnv*, jclass) {
    mc_sqlite_example_reset_counters();
}

// ─── Example "xor-fs" adapter counters ─────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_android_DemoXorFsAdapterCounters_nativeLoaded(
    JNIEnv*, jclass) {
    return mc_xor_fs_example_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_android_DemoXorFsAdapterCounters_nativeCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_xor_fs_example_created_count());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_android_DemoXorFsAdapterCounters_nativeResetCounters(
    JNIEnv*, jclass) {
    mc_xor_fs_example_reset_counters();
}

}  // extern "C"
