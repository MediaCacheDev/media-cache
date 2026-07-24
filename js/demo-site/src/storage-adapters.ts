/**
 * Shared storage-adapter registry for the video demos.
 *
 * Imported by BOTH the pages and the Service Worker entry so every side
 * constructs identical adapters (same backing store) for a given id. The id
 * doubles as the SW multi-instance routing name (`?__mc={id}`).
 *
 * `make()` returns a fresh adapter pointing at a fixed, per-id backing store
 * (OPFS dir / IDB db+store / Cache bucket). Calling it repeatedly yields
 * independent objects that share the same underlying data — exactly what we
 * want so the page (writer) and the SW (reader) line up, and so switching
 * adapters in the UI never wipes anything.
 */
import { MemoryStorageAdapter } from "media-cache";
import {
  CacheApiStorageAdapter,
  IndexedDBStorageAdapter,
  OPFSStorageAdapter,
} from "media-cache/web";
import type { StorageAdapter } from "media-cache";

/**
 * Backing-store scope. The MSE page and the SW path use **separate** physical
 * stores per adapter so each can be tested in isolation. The SW page's page
 * cache and the SW's own instance MUST share a scope (`"sw"`) so the worker
 * reads what the page wrote.
 */
export type AdapterScope = "mse" | "sw";

export interface AdapterDescriptor {
  /** Stable id; also the SW `__mc` instance name. */
  id: string;
  label: string;
  /**
   * Whether the adapter is shareable across the page↔SW boundary. Memory is
   * not (each thread has its own memory), so it's MSE-only.
   */
  swCompatible: boolean;
  /** Construct an adapter bound to the given scope's isolated backing store. */
  make: (scope: AdapterScope) => StorageAdapter;
}

export const STORAGE_ADAPTERS: AdapterDescriptor[] = [
  {
    id: "opfs",
    label: "OPFS",
    swCompatible: true,
    make: (scope) => new OPFSStorageAdapter({ directoryName: `demo-${scope}-opfs` }),
  },
  {
    id: "idb",
    label: "IndexedDB",
    swCompatible: true,
    make: (scope) =>
      new IndexedDBStorageAdapter({ dbName: `demo-${scope}-idb`, storeName: "media" }),
  },
  {
    id: "cacheapi",
    label: "Cache API",
    swCompatible: true,
    make: (scope) => new CacheApiStorageAdapter({ cacheName: `demo-${scope}-cacheapi` }),
  },
  {
    id: "memory",
    label: "Memory (MSE only)",
    swCompatible: false,
    make: () => new MemoryStorageAdapter(),
  },
];

/** Only the adapters that can be served by the Service Worker. */
export const SW_ADAPTERS = STORAGE_ADAPTERS.filter((a) => a.swCompatible);

export function getAdapter(id: string): AdapterDescriptor {
  return STORAGE_ADAPTERS.find((a) => a.id === id) ?? STORAGE_ADAPTERS[0];
}

/** Only these URLs are inspected for a streaming manifest. */
export const VIDEO_URL_PATTERN = /\/api\/media\//;

/** Map a request/stream URL to the cache key (path only — origin-independent). */
export function resolveVideoKey(url: string): string {
  return new URL(url, "http://x").pathname;
}
