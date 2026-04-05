/// <reference lib="webworker" />
import { createMediaCacheSWHandler } from "media-cache/sw";

declare const self: ServiceWorkerGlobalScope;

/**
 * Minimal IndexedDB-based SWStorageAdapter for testing the generic storage
 * code path in the SW handler. Uses a simple key→ArrayBuffer store.
 */
const DB_NAME = "e2e-generic-sw-store";
const STORE_NAME = "blobs";

function openDB(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore(STORE_NAME);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

const storage = {
  async read(key: string): Promise<ArrayBuffer | null> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readonly");
      const req = tx.objectStore(STORE_NAME).get(key);
      req.onsuccess = () => resolve(req.result ?? null);
      req.onerror = () => reject(req.error);
    });
  },
  async write(key: string, data: ArrayBuffer): Promise<void> {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, "readwrite");
      const req = tx.objectStore(STORE_NAME).put(data, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  },
};

const handler = createMediaCacheSWHandler({
  cacheName: "unused-in-generic-mode",
  storage,
  resolveKey: (url: string) => new URL(url).pathname,
  writeThrough: true,
});

self.addEventListener("fetch", handler);
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
