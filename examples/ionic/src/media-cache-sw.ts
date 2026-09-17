/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from 'media-cache/sw';

declare const self: ServiceWorkerGlobalScope;

const CACHE_NAME = 'media-cache';

const handler = createMediaCacheSWHandler({
  cacheName: CACHE_NAME,
  // Only intercept the demo gallery images - video is handled by the MSE
  // session (which tags its requests with X-MediaCache-MSE for bypass).
  urlPatterns: [/\/media\/images\//],
});

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', handler);
