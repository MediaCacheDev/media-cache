import type { MediaCachePlugin } from './definitions';

let _plugin: MediaCachePlugin | null = null;

export function setPluginRef(p: MediaCachePlugin): void {
  _plugin = p;
}

export function getPluginRef(): MediaCachePlugin | null {
  return _plugin;
}
