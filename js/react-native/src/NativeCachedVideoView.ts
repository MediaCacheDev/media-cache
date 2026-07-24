import { requireNativeComponent, type HostComponent } from 'react-native';

/**
 * Single registration point for the native `CachedVideoView`.
 *
 * `requireNativeComponent(name)` calls `ReactNativeViewConfigRegistry.register`
 * under the hood, which throws `Tried to register two views with the same name`
 * if the same view name is registered twice. Both `CachedVideo` (file playback)
 * and `StreamingVideo` (stream-while-cache) render the same underlying native
 * view, so they MUST share this one call rather than each invoking
 * `requireNativeComponent('CachedVideoView')` themselves.
 *
 * Exported untyped (`HostComponent<any>`); each consumer casts to its own
 * local `NativeProps` at the import site.
 */
export const NativeCachedVideoView: HostComponent<any> =
  requireNativeComponent<any>('CachedVideoView');
