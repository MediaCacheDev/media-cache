#include "JSIHeldBodyInstaller.h"
#include "JSIArrayBuffer.h"

#include <utility>

namespace mediacache::rn {

namespace jsi = facebook::jsi;

namespace {

class VectorBuffer final : public jsi::MutableBuffer {
 public:
  explicit VectorBuffer(std::vector<uint8_t> bytes) : bytes_(std::move(bytes)) {}
  size_t size() const override { return bytes_.size(); }
  uint8_t* data() override { return bytes_.data(); }

 private:
  std::vector<uint8_t> bytes_;
};

class BodyKeeper final : public jsi::HostObject {
 public:
  BodyKeeper(std::string token, std::shared_ptr<HeldBodyHooks> hooks)
      : token_(std::move(token)), hooks_(std::move(hooks)) {}
  ~BodyKeeper() override { hooks_->release(token_); }

 private:
  std::string token_;
  std::shared_ptr<HeldBodyHooks> hooks_;
};

std::string tokenArg(jsi::Runtime& rt, const jsi::Value* args, size_t count, const char* fn) {
  if (count < 1 || !args[0].isString()) {
    throw jsi::JSError(rt, std::string(fn) + "(token): expected a string argument");
  }
  return args[0].getString(rt).utf8(rt);
}

} // namespace

void installHeldBodyBindings(jsi::Runtime& runtime, std::shared_ptr<HeldBodyHooks> hooks) {
  auto read = jsi::Function::createFromHostFunction(
      runtime, jsi::PropNameID::forAscii(runtime, "__mc_readHeldBody"), 1,
      [hooks](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args, size_t count) -> jsi::Value {
        std::string token = tokenArg(rt, args, count, "__mc_readHeldBody");
        auto bytes = hooks->read(token);
        if (!bytes) {
          throw jsi::JSError(rt, "[media-cache] network-only body was released: " + token);
        }
        return toArrayBuffer(rt, std::make_shared<VectorBuffer>(std::move(*bytes)));
      });
  runtime.global().setProperty(runtime, "__mc_readHeldBody", std::move(read));

  auto hold = jsi::Function::createFromHostFunction(
      runtime, jsi::PropNameID::forAscii(runtime, "__mc_holdBody"), 1,
      [hooks](jsi::Runtime& rt, const jsi::Value&, const jsi::Value* args, size_t count) -> jsi::Value {
        std::string token = tokenArg(rt, args, count, "__mc_holdBody");
        return jsi::Object::createFromHostObject(rt, std::make_shared<BodyKeeper>(std::move(token), hooks));
      });
  runtime.global().setProperty(runtime, "__mc_holdBody", std::move(hold));
}

} // namespace mediacache::rn
