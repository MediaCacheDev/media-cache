/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from 'media-cache/sw';

declare const self: ServiceWorkerGlobalScope;

const CACHE_NAME = 'media-cache';

const handler = createMediaCacheSWHandler({
  cacheName: CACHE_NAME,
  rangeStorage: {
    directoryName: 'media-cache',
    urlPatterns: [/\.mp4$/, /\.webm$/, /\.m4s$/, /\.ts$/],
    resolveKey: (url) => new URL(url).pathname,
  },
});

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', handler);
