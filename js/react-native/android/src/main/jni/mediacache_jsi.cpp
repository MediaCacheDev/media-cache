// JNI shim that lets the Kotlin TurboModule install our shared JSI host
// functions (`globalThis.__mc_readBytes`, `__mc_writeBytes`, and the
// `__mc_index` host object) on the active Hermes runtime, and pump the
// (instanceId → MediaCache*) registry that the JSI write + index fast
// paths depend on.
//
// We resolve the runtime pointer from `ReactApplicationContext.
// javaScriptContextHolder.get()` (a `long`-encoded `jsi::Runtime *`) on
// the Kotlin side and pass it down through this method. The Kotlin
// caller is responsible for ensuring it runs on the JS queue thread -
// see `MediaCacheModule.installJSI()`.

#include <jni.h>
#include <jsi/jsi.h>

#include "../../../../cpp/JSIReadBytesInstaller.h"
#include "../../../../cpp/JSIWriteBytesInstaller.h"
#include "../../../../cpp/JSIIndexInstaller.h"
#include "../../../../cpp/JSICompositeInstaller.h"
#include "../../../../cpp/MediaCacheInstanceRegistry.h"

namespace mc { class MediaCache; }
namespace mediacache { class MediaCache; }

extern "C" JNIEXPORT jboolean JNICALL
Java_dev_mediacache_reactnative_MediaCacheModule_nativeInstallJSI(
    JNIEnv* /*env*/,
    jclass /*clazz*/,
    jlong jsiRuntimePtr) {
  if (jsiRuntimePtr == 0) return JNI_FALSE;
  auto* runtime = reinterpret_cast<facebook::jsi::Runtime*>(jsiRuntimePtr);
  try {
    mediacache::rn::installReadBytesBinding(*runtime);
    mediacache::rn::installWriteBytesBinding(*runtime);
    // Zero-copy index access (`globalThis.__mc_index`) - same registry
    // the write fast path uses; lets the JS store skip the bridge mirror.
    mediacache::rn::installIndexBinding(*runtime);
    // Zero-copy byte-range read + composite member read/write
    // (`__mc_readRange` / `__mc_composite*`) - fast path for
    // `cache.readRange` and `cache.composite(...)`.
    mediacache::rn::installCompositeBindings(*runtime);
    return JNI_TRUE;
  } catch (...) {
    return JNI_FALSE;
  }
}

// Bridge `MediaCache.kt`'s `getNativePtr() -> Long` (a raw
// `mediacache::MediaCache*` reinterpret_cast'd to jlong) into the C++
// instance registry that the JSI `__mc_writeBytes` host fn reads.
//
// Called from `MediaCacheModule.create()` immediately after the C++
// MediaCache pointer is allocated, and from `destroyInstance()` right
// before deletion. Lock ordering: the registry holds its own mutex, so
// these calls are safe to interleave with concurrent JSI puts on the
// JS thread (the lookup blocks just long enough to copy the pointer).
extern "C" JNIEXPORT void JNICALL
Java_dev_mediacache_reactnative_MediaCacheModule_nativeRegisterInstance(
    JNIEnv* /*env*/,
    jclass /*clazz*/,
    jint instanceId,
    jlong nativePtr) {
  if (nativePtr == 0) return;
  auto* cache = reinterpret_cast<mediacache::MediaCache*>(nativePtr);
  mediacache::rn::InstanceRegistry::registerCache(static_cast<int>(instanceId), cache);
}

extern "C" JNIEXPORT void JNICALL
Java_dev_mediacache_reactnative_MediaCacheModule_nativeUnregisterInstance(
    JNIEnv* /*env*/,
    jclass /*clazz*/,
    jint instanceId) {
  mediacache::rn::InstanceRegistry::unregisterCache(static_cast<int>(instanceId));
}
