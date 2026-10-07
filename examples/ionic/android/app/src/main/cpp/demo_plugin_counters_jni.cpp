// JNI bridge used by the DemoPluginCountersPlugin Capacitor plugin
// (see android/app/src/main/java/.../DemoPluginCountersPlugin.kt).
//
// Symmetric with test-app-android, test-app-ios, test-app-rn, and
// test-app-flutter - every tester app exposes the same three-method
// surface (pluginsLoaded, getCounter, reset) on top of the shared
// `tester-plugins/demo_plugins.cpp` so the e2e matrices stay
// bit-identical across platforms.

#include <jni.h>

#include "demo_plugins.h"
#include "demo_eviction_policies.h"
#include "demo_strategies.h"
#include "sqlite_adapters_example.h"
#include "xor_fs_adapter_example.h"

extern "C" {

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativePluginsLoaded(
    JNIEnv*, jclass) {
    return mc_demo_plugins_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeGetCounter(
    JNIEnv* env, jclass, jstring hookName) {
    if (hookName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(hookName, nullptr);
    int n = mc_demo_get_counter(utf);
    env->ReleaseStringUTFChars(hookName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeResetCounters(
    JNIEnv*, jclass) {
    mc_demo_reset_counters();
}

// ─── Eviction-policy counters ──────────────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativePoliciesLoaded(
    JNIEnv*, jclass) {
    return mc_demo_policies_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativePolicyCreatedCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_policy_created_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativePolicyCandidatesCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_policy_candidates_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeResetPolicyCounters(
    JNIEnv*, jclass) {
    mc_demo_policy_reset_counters();
}

// ─── Cache-strategy counters ───────────────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeStrategiesLoaded(
    JNIEnv*, jclass) {
    return mc_demo_strategies_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeStrategyCreatedCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_strategy_created_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeStrategyHandledCount(
    JNIEnv* env, jclass, jstring typeName) {
    if (typeName == nullptr) return 0;
    const char* utf = env->GetStringUTFChars(typeName, nullptr);
    int n = mc_demo_strategy_handled_count(utf);
    env->ReleaseStringUTFChars(typeName, utf);
    return static_cast<jint>(n);
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeResetStrategyCounters(
    JNIEnv*, jclass) {
    mc_demo_strategy_reset_counters();
}

// ─── Example SQLite-adapter counters ───────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeSqliteLoaded(
    JNIEnv*, jclass) {
    return mc_sqlite_example_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeSqliteIndexCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_sqlite_example_index_created_count());
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeSqliteStorageCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_sqlite_example_storage_created_count());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeResetSqliteCounters(
    JNIEnv*, jclass) {
    mc_sqlite_example_reset_counters();
}

// ─── Example "xor-fs" adapter counters ─────────────────────────────────────

JNIEXPORT jboolean JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeXorFsLoaded(
    JNIEnv*, jclass) {
    return mc_xor_fs_example_loaded() ? JNI_TRUE : JNI_FALSE;
}

JNIEXPORT jint JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeXorFsCreatedCount(
    JNIEnv*, jclass) {
    return static_cast<jint>(mc_xor_fs_example_created_count());
}

JNIEXPORT void JNICALL
Java_dev_mediacache_demo_ionic_android_DemoPluginCountersPlugin_nativeResetXorFsCounters(
    JNIEnv*, jclass) {
    mc_xor_fs_example_reset_counters();
}

}  // extern "C"
