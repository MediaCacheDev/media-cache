#pragma once

#include <mutex>
#include <unordered_map>

namespace mediacache { class MediaCache; }

namespace mediacache::rn {

/**
 * Process-wide, thread-safe map from JS-visible `instanceId` (assigned by
 * the platform module on `create()`) to the underlying C++
 * `mediacache::MediaCache*`.
 *
 * Why a separate registry and not "ask the platform module"? The JSI host
 * function for `__mc_writeBytes` runs on the JS thread and needs a
 * synchronous cache lookup. Bouncing back into Obj-C / Kotlin from there
 * would add a pthread hop (and JNI-attach on Android) per put, which
 * defeats the point of the JSI fast path. Threading a `std::function`
 * lookup through the installer also works but spreads ownership across
 * Obj-C `__weak` captures and JNI globals — the registry keeps the
 * lifecycle accounting in one place.
 *
 * Lifetime contract: the platform layer MUST call `unregisterCache` on
 * the `instanceId` *before* it deletes the C++ `MediaCache*`. Failing to
 * do so makes the dangling pointer reachable from any subsequent JSI put,
 * which would crash unpredictably. Both `MediaCacheModule.mm` (iOS) and
 * `MediaCacheModule.kt` (Android) call into this registry from their
 * `create()` and `destroyInstance()` paths.
 */
class InstanceRegistry {
 public:
  static void registerCache(int instanceId, mediacache::MediaCache* cache);
  static void unregisterCache(int instanceId);
  /**
   * Returns the cache pointer for `instanceId`, or `nullptr` if no
   * entry exists. Safe to call from any thread.
   */
  static mediacache::MediaCache* lookup(int instanceId);

 private:
  static std::mutex& mutex();
  static std::unordered_map<int, mediacache::MediaCache*>& map();
};

}  // namespace mediacache::rn
