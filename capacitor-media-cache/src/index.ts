import { registerPlugin } from '@capacitor/core';

import type { MediaCachePlugin } from './definitions';
import { setPluginRef } from './plugin-ref';

const MediaCache = registerPlugin<MediaCachePlugin>('MediaCache', {
  web: () => import('./web').then((m) => new m.MediaCacheWeb()),
});

setPluginRef(MediaCache as unknown as MediaCachePlugin);

// Side-effect: registers <media-cache-player> custom element (after plugin ref is set)
import './media-cache-player';

export * from './definitions';
export { MediaCache };
export { MediaCachePlayerElement } from './media-cache-player';
