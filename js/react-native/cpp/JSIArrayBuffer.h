#pragma once

#include <jsi/jsi.h>

#include <memory>

namespace mediacache::rn {

// Hands native bytes to JS as an ArrayBuffer. Zero-copy on engines that can
// wrap native memory (Hermes). React Native's JavaScriptCore cannot - its
// `createArrayBuffer(MutableBuffer)` throws "Not implemented" - so there the
// bytes are copied once into an ArrayBuffer allocated by JS.
facebook::jsi::ArrayBuffer toArrayBuffer(
    facebook::jsi::Runtime& rt,
    std::shared_ptr<facebook::jsi::MutableBuffer> buffer);

} // namespace mediacache::rn
