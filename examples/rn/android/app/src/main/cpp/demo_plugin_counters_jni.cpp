// JNI bridge used by the DemoPluginCountersModule native module
// (see android/app/src/main/java/.../DemoPluginCountersModule.kt).
//
// Symmetric with test-app-android and test-app-ios - all three tester
// apps expose the same three-method surface (pluginsLoaded, getCounter,
// reset) so the e2e test matrices stay bit-identical across platforms.

#include <jni.h>

#include "demo_plugins.h"
#include "demo_eviction_policies.h"
#include "demo_strategies.h"
#include "sqlite_adapters_example.h"
#include "xor_fs_adapter_example.h"

extern "C" {

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativePluginsLoaded(
    JNIEnv*, jclass) {
    return mc_demo_plugins_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeGetCounter(
    JNIEnv* env, jclass, jstring hookName) {
    if (hookName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(hookName, nullptr);
    int n = mc_demo_get_counter(utf);
    env->ReleaseStringUTFChars(hookName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeResetCounters(
    JNIEnv*, jclass) {
    mc_demo_reset_counters();
}

// ─── Eviction-policy counters (routed through the same RN native module) ───

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativePoliciesLoaded(
    JNIEnv*, jclass) {
    return mc_demo_policies_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativePolicyCreatedCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_policy_created_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativePolicyCandidatesCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_policy_candidates_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeResetPolicyCounters(
    JNIEnv*, jclass) {
    mc_demo_policy_reset_counters();
}

// ─── Cache-strategy counters (same RN native module) ───────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeStrategiesLoaded(
    JNIEnv*, jclass) {
    return mc_demo_strategies_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeStrategyCreatedCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_strategy_created_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeStrategyHandledCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_strategy_handled_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeResetStrategyCounters(
    JNIEnv*, jclass) {
    mc_demo_strategy_reset_counters();
}

// ─── Example SQLite-adapter counters (same RN native module) ───────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeSqliteLoaded(
    JNIEnv*, jclass) {
    return mc_sqlite_example_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeSqliteIndexCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_sqlite_example_index_created_count());
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeSqliteStorageCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_sqlite_example_storage_created_count());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeResetSqliteCounters(
    JNIEnv*, jclass) {
    mc_sqlite_example_reset_counters();
}

// ─── Example "xor-fs" adapter counters (same RN native module) ─────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeXorFsLoaded(
    JNIEnv*, jclass) {
    return mc_xor_fs_example_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeXorFsCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_xor_fs_example_created_count());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_rn_android_DemoPluginCountersModule_nativeResetXorFsCounters(
    JNIEnv*, jclass) {
    mc_xor_fs_example_reset_counters();
}

}  // extern "C"
