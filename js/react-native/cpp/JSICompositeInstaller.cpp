#include "JSICompositeInstaller.h"
#include "JSIArrayBuffer.h"
#include "MediaCacheInstanceRegistry.h"

// Cross-platform header lookup for libmediacache (see
// `MediaCacheInstanceRegistry.cpp`): iOS exposes the C++ core as a CocoaPods
// framework, Android via the prefab.
#if __has_include(<CMediaCache/mediacache/media_cache.h>)
#include <CMediaCache/mediacache/media_cache.h>
#include <CMediaCache/mediacache/composite_store.h>
#else
#include <mediacache/media_cache.h>
#include <mediacache/composite_store.h>
#endif

#include <chrono>
#include <cstdint>
#include <memory>
#include <optional>
#include <string>
#include <vector>

namespace mediacache::rn {

namespace jsi = facebook::jsi;

namespace {

// Owning byte buffer handed to the JS engine; JSI calls `~OwnedVecBuffer`
// once JS drops the last reference to the ArrayBuffer. Wraps the
// `std::vector<uint8_t>` returned by the cache so there's no extra copy.
class OwnedVecBuffer final : public jsi::MutableBuffer {
 public:
  explicit OwnedVecBuffer(std::vector<uint8_t> data) : data_(std::move(data)) {}
  size_t size() const override { return data_.size(); }
  uint8_t* data() override { return data_.data(); }

 private:
  std::vector<uint8_t> data_;
};

// Wrap an optional byte vector into an ArrayBuffer, or JS `null` when the
// data is absent/empty (range or member not fully present). Keeps the
// "missing → null" contract identical to the base64 bridge's "" sentinel.
jsi::Value bytesOrNull(jsi::Runtime& rt,
                       std::optional<std::vector<uint8_t>>&& maybe) {
  if (!maybe.has_value() || maybe->empty()) {
    return jsi::Value::null();
  }
  auto owned = std::make_shared<OwnedVecBuffer>(std::move(*maybe));
  return jsi::Value(toArrayBuffer(rt, std::move(owned)));
}

mediacache::MediaCache* lookupOrThrow(jsi::Runtime& rt, const jsi::Value& arg,
                                      const char* fn) {
  if (!arg.isNumber()) {
    throw jsi::JSError(rt, std::string(fn) + ": instanceId must be a number");
  }
  int instanceId = static_cast<int>(arg.asNumber());
  mediacache::MediaCache* cache = InstanceRegistry::lookup(instanceId);
  if (cache == nullptr) {
    throw jsi::JSError(rt, std::string(fn) + ": no cache instance for id " +
                               std::to_string(instanceId));
  }
  return cache;
}

}  // namespace

void installCompositeBindings(jsi::Runtime& runtime) {
  // __mc_readRange(instanceId, cacheKey, start, end) -> ArrayBuffer | null
  runtime.global().setProperty(
      runtime, "__mc_readRange",
      jsi::Function::createFromHostFunction(
          runtime, jsi::PropNameID::forAscii(runtime, "__mc_readRange"),
          /*paramCount=*/4,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            if (count < 4 || !args[1].isString() || !args[2].isNumber() ||
                !args[3].isNumber()) {
              throw jsi::JSError(
                  rt,
                  "__mc_readRange(instanceId, cacheKey, start, end): bad arguments");
            }
            auto* cache = lookupOrThrow(rt, args[0], "__mc_readRange");
            std::string cacheKey = args[1].getString(rt).utf8(rt);
            auto start = static_cast<int64_t>(args[2].asNumber());
            auto end = static_cast<int64_t>(args[3].asNumber());
            try {
              // Bounded timeout: this host fn runs synchronously on the JS
              // thread, so we must not block the UI for the default 10s on a
              // miss. Already-present bytes return immediately (the read-back
              // contract after an awaited get({range})); a genuinely absent
              // slice resolves to null quickly. The base64 bridge fallback
              // keeps the default timeout since it runs off the JS thread.
              return bytesOrNull(
                  rt, cache->readBlocking(cacheKey, start, end,
                                          std::chrono::milliseconds(250)));
            } catch (const std::exception& e) {
              throw jsi::JSError(rt,
                                 std::string("__mc_readRange: ") + e.what());
            }
          }));

  // __mc_compositeReadMember(instanceId, parentCacheKey, memberId)
  //   -> ArrayBuffer | null
  runtime.global().setProperty(
      runtime, "__mc_compositeReadMember",
      jsi::Function::createFromHostFunction(
          runtime,
          jsi::PropNameID::forAscii(runtime, "__mc_compositeReadMember"),
          /*paramCount=*/3,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            if (count < 3 || !args[1].isString() || !args[2].isString()) {
              throw jsi::JSError(
                  rt,
                  "__mc_compositeReadMember(instanceId, parentCacheKey, memberId): "
                  "bad arguments");
            }
            auto* cache = lookupOrThrow(rt, args[0], "__mc_compositeReadMember");
            std::string parentCacheKey = args[1].getString(rt).utf8(rt);
            std::string memberId = args[2].getString(rt).utf8(rt);
            try {
              return bytesOrNull(
                  rt, cache->compositeStore().readMember(parentCacheKey, memberId));
            } catch (const std::exception& e) {
              throw jsi::JSError(
                  rt, std::string("__mc_compositeReadMember: ") + e.what());
            }
          }));

  // __mc_compositeWriteMember(instanceId, parentCacheKey, memberId, data, ttlSec)
  //   -> undefined
  runtime.global().setProperty(
      runtime, "__mc_compositeWriteMember",
      jsi::Function::createFromHostFunction(
          runtime,
          jsi::PropNameID::forAscii(runtime, "__mc_compositeWriteMember"),
          /*paramCount=*/5,
          [](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args,
             size_t count) -> jsi::Value {
            if (count < 5 || !args[1].isString() || !args[2].isString() ||
                !args[3].isObject() || !args[4].isNumber()) {
              throw jsi::JSError(
                  rt,
                  "__mc_compositeWriteMember(instanceId, parentCacheKey, memberId, "
                  "data, ttlSec): bad arguments");
            }
            auto* cache =
                lookupOrThrow(rt, args[0], "__mc_compositeWriteMember");
            std::string parentCacheKey = args[1].getString(rt).utf8(rt);
            std::string memberId = args[2].getString(rt).utf8(rt);
            jsi::Object dataObj = args[3].getObject(rt);
            if (!dataObj.isArrayBuffer(rt)) {
              throw jsi::JSError(
                  rt, "__mc_compositeWriteMember: data must be an ArrayBuffer");
            }
            // Zero-copy view into the JS heap, valid for the call; writeMember
            // synchronously memcpy's into the store so we never retain it.
            jsi::ArrayBuffer ab = dataObj.getArrayBuffer(rt);
            auto ttlSec = static_cast<int64_t>(args[4].asNumber());
            try {
              cache->compositeStore().writeMember(parentCacheKey, memberId,
                                                  ab.data(rt), ab.size(rt),
                                                  ttlSec);
            } catch (const std::exception& e) {
              throw jsi::JSError(
                  rt, std::string("__mc_compositeWriteMember: ") + e.what());
            }
            return jsi::Value::undefined();
          }));
}

}  // namespace mediacache::rn
