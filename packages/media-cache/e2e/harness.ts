import { OPFSStorageAdapter } from "media-cache/web";

declare global {
  interface Window {
    createAdapter: (dirName?: string) => OPFSStorageAdapter;
    OPFSStorageAdapter: typeof OPFSStorageAdapter;
    HARNESS_READY: boolean;
  }
}

window.createAdapter = (dirName?: string) =>
  new OPFSStorageAdapter({ directoryName: dirName ?? `e2e-${Date.now()}` });

window.OPFSStorageAdapter = OPFSStorageAdapter;
window.HARNESS_READY = true;
