// JNI shim that lets the Kotlin TurboModule install our shared JSI host
// function (`globalThis.__mc_readBytes`) on the active Hermes runtime.
//
// We resolve the runtime pointer from `ReactApplicationContext.
// javaScriptContextHolder.get()` (a `long`-encoded `jsi::Runtime *`) on
// the Kotlin side and pass it down through this method. The Kotlin
// caller is responsible for ensuring it runs on the JS queue thread —
// see `MediaCacheModule.installJSI()`.

#include <jni.h>
#include <jsi/jsi.h>

#include "../../../../cpp/JSIReadBytesInstaller.h"

extern "C" JNIEXPORT jboolean JNICALL
Java_com_mediacache_reactnative_MediaCacheModule_nativeInstallJSI(
    JNIEnv* /*env*/,
    jclass /*clazz*/,
    jlong jsiRuntimePtr) {
  if (jsiRuntimePtr == 0) return JNI_FALSE;
  auto* runtime = reinterpret_cast<facebook::jsi::Runtime*>(jsiRuntimePtr);
  try {
    mediacache::rn::installReadBytesBinding(*runtime);
    return JNI_TRUE;
  } catch (...) {
    return JNI_FALSE;
  }
}
