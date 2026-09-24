#include "JSIReadBytesInstaller.h"
#include "JSIArrayBuffer.h"

#include <cerrno>
#include <cstdio>
#include <cstring>
#include <memory>
#include <string>

namespace mediacache::rn {

namespace jsi = facebook::jsi;

namespace {

// Owning byte buffer that JSI hands ownership of to the JS engine. JSI
// will call `~OwnedBuffer` once JS no longer references the ArrayBuffer.
class OwnedBuffer final : public jsi::MutableBuffer {
 public:
  OwnedBuffer(std::unique_ptr<uint8_t[]> data, size_t size)
      : data_(std::move(data)), size_(size) {}

  size_t size() const override { return size_; }
  uint8_t* data() override { return data_.get(); }

 private:
  std::unique_ptr<uint8_t[]> data_;
  size_t size_;
};

// Read a file off disk into a heap-allocated buffer. Returns nullptr +
// sets `errMsg` on failure. Uses C stdio (universally available on iOS
// + Android; no dependency on Folly / posix_madvise variants).
std::unique_ptr<uint8_t[]> readFileToBuffer(
    const std::string& path,
    size_t& outSize,
    std::string& errMsg) {
  FILE* fp = std::fopen(path.c_str(), "rb");
  if (!fp) {
    errMsg = std::string("[media-cache] open failed for \"") + path +
             "\": " + std::strerror(errno);
    return nullptr;
  }

  if (std::fseek(fp, 0, SEEK_END) != 0) {
    errMsg = std::string("[media-cache] seek failed for \"") + path +
             "\": " + std::strerror(errno);
    std::fclose(fp);
    return nullptr;
  }
  long len = std::ftell(fp);
  if (len < 0) {
    errMsg = std::string("[media-cache] ftell failed for \"") + path + "\"";
    std::fclose(fp);
    return nullptr;
  }
  std::rewind(fp);

  auto buffer = std::make_unique<uint8_t[]>(static_cast<size_t>(len));
  size_t read = 0;
  if (len > 0) {
    read = std::fread(buffer.get(), 1, static_cast<size_t>(len), fp);
  }
  std::fclose(fp);

  if (read != static_cast<size_t>(len)) {
    errMsg = std::string("[media-cache] short read for \"") + path +
             "\" (got " + std::to_string(read) + " of " +
             std::to_string(len) + " bytes)";
    return nullptr;
  }

  outSize = static_cast<size_t>(len);
  return buffer;
}

} // namespace

void installReadBytesBinding(jsi::Runtime& runtime) {
  auto hostFn = jsi::Function::createFromHostFunction(
      runtime,
      jsi::PropNameID::forAscii(runtime, "__mc_readBytes"),
      /*paramCount=*/1,
      [](jsi::Runtime& rt,
         const jsi::Value& /*thisVal*/,
         const jsi::Value* args,
         size_t count) -> jsi::Value {
        if (count < 1 || !args[0].isString()) {
          throw jsi::JSError(
              rt, "__mc_readBytes(path): expected a string argument");
        }
        std::string path = args[0].getString(rt).utf8(rt);

        size_t size = 0;
        std::string errMsg;
        auto data = readFileToBuffer(path, size, errMsg);
        if (!data) {
          throw jsi::JSError(rt, errMsg);
        }

        auto owned = std::make_shared<OwnedBuffer>(std::move(data), size);
        return toArrayBuffer(rt, std::move(owned));
      });

  runtime.global().setProperty(runtime, "__mc_readBytes", std::move(hostFn));
}

} // namespace mediacache::rn
