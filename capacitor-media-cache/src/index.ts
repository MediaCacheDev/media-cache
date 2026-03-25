import { registerPlugin } from '@capacitor/core';

import type { MediaCachePlugin } from './definitions';

const MediaCache = registerPlugin<MediaCachePlugin>('MediaCache', {
  web: () => import('./web').then((m) => new m.MediaCacheWeb()),
});

export * from './definitions';
export { MediaCache };
