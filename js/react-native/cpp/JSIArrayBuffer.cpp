#include "JSIArrayBuffer.h"

#include <atomic>
#include <cstring>

namespace mediacache::rn {

namespace jsi = facebook::jsi;

namespace {

// The engine is fixed for the life of the process, so one failed attempt
// settles it, and later reads skip the throw.
std::atomic<bool> wrapUnsupported{false};

jsi::ArrayBuffer copyIntoJsArrayBuffer(jsi::Runtime& rt,
                                       jsi::MutableBuffer& buffer) {
  const size_t size = buffer.size();
  jsi::Function ctor = rt.global().getPropertyAsFunction(rt, "ArrayBuffer");
  jsi::ArrayBuffer out = ctor.callAsConstructor(rt, static_cast<double>(size))
                             .getObject(rt)
                             .getArrayBuffer(rt);
  if (size > 0) {
    std::memcpy(out.data(rt), buffer.data(), size);
  }
  return out;
}

} // namespace

jsi::ArrayBuffer toArrayBuffer(jsi::Runtime& rt,
                               std::shared_ptr<jsi::MutableBuffer> buffer) {
  if (!wrapUnsupported.load(std::memory_order_relaxed)) {
    try {
      return jsi::ArrayBuffer(rt, buffer);
    } catch (...) {
      // JSC throws std::logic_error, but a typed catch misses it on Android:
      // libreactnative.so carries its own weak copy of that type_info, the
      // JSC library binds to it, and libc++abi matches catch types by address.
      wrapUnsupported.store(true, std::memory_order_relaxed);
    }
  }
  return copyIntoJsArrayBuffer(rt, *buffer);
}

} // namespace mediacache::rn
