export * from './types';
export { MediaCache, serializeConfig } from './MediaCache';
export { NativeBackend, createNativeBackend } from './native-backend';
export { CachedVideo } from './CachedVideo';
export type { CachedVideoProps, CachedVideoSource, CachedVideoHandle } from './CachedVideo';
export { setupWebServiceWorker, isWebServiceWorkerActive } from './web-helpers';
export type { WebServiceWorkerOptions } from './web-helpers';

// Re-export `createJSBackend` from `media-cache/react-native` for cross-platform
// symmetry — this lets users import both backend factories from a single
// package and pass them to `createReactNativeCache` as factory functions per
// platform. The same re-export exists in `./index.web.ts` so the import
// `{ createNativeBackend, createJSBackend }` works on every platform.
export { createJSBackend, JsBackend } from 'media-cache/react-native';
