export { IndexedDBStorageAdapter } from "./storage/indexeddb-storage.js";
export type { IndexedDBStorageConfig } from "./storage/indexeddb-storage.js";
export { CacheApiStorageAdapter } from "./storage/cache-api-storage.js";
export type { CacheApiStorageConfig } from "./storage/cache-api-storage.js";
export { OPFSStorageAdapter } from "./storage/opfs-storage.js";
export type { OPFSStorageConfig } from "./storage/opfs-storage.js";
export {
  requestPersistentStorage,
  getStorageEstimate,
} from "../sw-register.js";
