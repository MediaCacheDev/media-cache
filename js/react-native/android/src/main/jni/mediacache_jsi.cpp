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

#include <memory>
#include <optional>
#include <string>
#include <vector>

#include "../../../../cpp/JSIReadBytesInstaller.h"
#include "../../../../cpp/JSIWriteBytesInstaller.h"
#include "../../../../cpp/JSIIndexInstaller.h"
#include "../../../../cpp/JSICompositeInstaller.h"
#include "../../../../cpp/JSIHeldBodyInstaller.h"
#include "../../../../cpp/MediaCacheInstanceRegistry.h"

namespace mc { class MediaCache; }
namespace mediacache { class MediaCache; }

namespace {

// Network-only bodies live in `MediaCacheModule.heldBodies` (Kotlin); these
// hooks reach them through its two statics. `release` also runs from garbage
// collection, possibly on a thread the JVM has not seen, hence the attach.
JNIEnv* envForThisThread(JavaVM* vm) {
  JNIEnv* env = nullptr;
  if (vm->GetEnv(reinterpret_cast<void**>(&env), JNI_VERSION_1_6) == JNI_EDETACHED) {
    vm->AttachCurrentThreadAsDaemon(&env, nullptr);
  }
  return env;
}

std::shared_ptr<mediacache::rn::HeldBodyHooks> heldBodyHooks(JNIEnv* env, jclass moduleClass) {
  JavaVM* vm = nullptr;
  env->GetJavaVM(&vm);
  auto cls = static_cast<jclass>(env->NewGlobalRef(moduleClass));
  jmethodID bytesMethod = env->GetStaticMethodID(cls, "heldBytes", "(Ljava/lang/String;)[B");
  jmethodID releaseMethod = env->GetStaticMethodID(cls, "releaseHeld", "(Ljava/lang/String;)V");
  if (!bytesMethod || !releaseMethod) {
    env->ExceptionClear();
    return nullptr;
  }

  auto hooks = std::make_shared<mediacache::rn::HeldBodyHooks>();
  hooks->read = [vm, cls, bytesMethod](const std::string& token) -> std::optional<std::vector<uint8_t>> {
    JNIEnv* e = envForThisThread(vm);
    if (!e) return std::nullopt;
    jstring jToken = e->NewStringUTF(token.c_str());
    auto array = static_cast<jbyteArray>(e->CallStaticObjectMethod(cls, bytesMethod, jToken));
    e->DeleteLocalRef(jToken);
    if (e->ExceptionCheck()) {
      e->ExceptionClear();
      return std::nullopt;
    }
    if (!array) return std::nullopt;
    std::vector<uint8_t> bytes(static_cast<size_t>(e->GetArrayLength(array)));
    e->GetByteArrayRegion(array, 0, static_cast<jsize>(bytes.size()), reinterpret_cast<jbyte*>(bytes.data()));
    e->DeleteLocalRef(array);
    return bytes;
  };
  hooks->release = [vm, cls, releaseMethod](const std::string& token) {
    JNIEnv* e = envForThisThread(vm);
    if (!e) return;
    jstring jToken = e->NewStringUTF(token.c_str());
    e->CallStaticVoidMethod(cls, releaseMethod, jToken);
    e->DeleteLocalRef(jToken);
    if (e->ExceptionCheck()) e->ExceptionClear();
  };
  return hooks;
}

} // namespace

extern "C" JNIEXPORT jboolean JNICALL
Java_dev_mediacache_reactnative_MediaCacheModule_nativeInstallJSI(
    JNIEnv* env,
    jclass clazz,
    jlong jsiRuntimePtr) {
  if (jsiRuntimePtr == 0) return JNI_FALSE;
  auto* runtime = reinterpret_cast<facebook::jsi::Runtime*>(jsiRuntimePtr);
  try {
    // Network-only bodies: read, and release when JS collects the result.
    // Created once - a reload reinstalls on a new runtime with the same hooks.
    static auto hooks = heldBodyHooks(env, clazz);
    if (hooks) mediacache::rn::installHeldBodyBindings(*runtime, hooks);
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
