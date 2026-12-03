// React Navigation 7 calls Object.hasOwn (ES2022), which Android's JavaScriptCore
// (jsc-android, a 2019 WebKit) lacks: the first tab switch throws and the app
// crashes. The tester app's own dependency, not media-cache's.
if (typeof Object.hasOwn !== 'function') {
  Object.defineProperty(Object, 'hasOwn', {
    value: (object, key) => Object.prototype.hasOwnProperty.call(object, key),
    configurable: true,
    writable: true,
  });
}
