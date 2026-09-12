import type { ByteRange } from "../types.js";

/**
 * Minimal interface for react-native-fs.
 * We accept only what we use, so consumers are not locked to a specific version.
 */
export interface RNFSDownloadBeginCallbackResult {
  jobId: number;
  statusCode: number;
  contentLength: number;
  headers: Record<string, string>;
}

export interface RNFSDownloadProgressCallbackResult {
  jobId: number;
  contentLength: number;
  bytesWritten: number;
}

export interface RNFSDownloadOptions {
  fromUrl: string;
  toFile: string;
  headers?: Record<string, string>;
  begin?: (res: RNFSDownloadBeginCallbackResult) => void;
  progress?: (res: RNFSDownloadProgressCallbackResult) => void;
  progressInterval?: number;
}

export interface RNFSDownloadResult {
  jobId: number;
  statusCode: number;
  bytesWritten: number;
}

export interface RNFS {
  CachesDirectoryPath: string;
  DocumentDirectoryPath: string;
  readFile(path: string, encoding: "base64"): Promise<string>;
  writeFile(path: string, content: string, encoding: "base64"): Promise<void>;
  unlink(path: string): Promise<void>;
  /** Move/rename a file (used to commit a staged download onto its final key). */
  moveFile(filepath: string, destPath: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ size: number; isDirectory(): boolean }>;
  readDir(path: string): Promise<Array<{ path: string; name: string; isDirectory(): boolean; size: number }>>;
  mkdir(path: string, options?: { NSURLIsExcludedFromBackupKey?: boolean }): Promise<void>;
  /** Native download straight to `toFile`. Returns a cancelable job + promise. */
  downloadFile(options: RNFSDownloadOptions): { jobId: number; promise: Promise<RNFSDownloadResult> };
  /** Cancel an in-flight `downloadFile` job. */
  stopDownload?(jobId: number): void;
}

/**
 * Minimal interface for expo-file-system.
 */
export interface ExpoFS {
  cacheDirectory: string | null;
  documentDirectory: string | null;
  readAsStringAsync(uri: string, options?: { encoding: string }): Promise<string>;
  writeAsStringAsync(uri: string, content: string, options?: { encoding: string }): Promise<void>;
  deleteAsync(uri: string, options?: { idempotent?: boolean }): Promise<void>;
  /** Move/rename a file (used to commit a staged download onto its final key). */
  moveAsync(options: { from: string; to: string }): Promise<void>;
  getInfoAsync(uri: string): Promise<{ exists: boolean; size?: number; isDirectory?: boolean; uri: string }>;
  makeDirectoryAsync(uri: string, options?: { intermediates?: boolean }): Promise<void>;
  readDirectoryAsync(uri: string): Promise<string[]>;
  /** Native download straight to `fileUri`. Resolves with status + headers. */
  downloadAsync(
    uri: string,
    fileUri: string,
    options?: { headers?: Record<string, string> }
  ): Promise<{ status: number; headers: Record<string, string>; uri: string; md5?: string }>;
}

/** Storage location preference for React Native. */
export type RNStorageLocation = "cache" | "documents";

/** Configuration for the React Native filesystem storage adapter. */
export interface RNStorageConfig {
  fs: RNFS;
  location?: RNStorageLocation;
  subdir?: string;
}

/** Configuration for the Expo filesystem storage adapter. */
export interface ExpoStorageConfig {
  fs: ExpoFS;
  location?: RNStorageLocation;
  subdir?: string;
}

/**
 * Player adapter interface — the bridge between the video player and the cache.
 * All methods except getStreamUri() are optional.
 */
export interface PlayerAdapter {
  getStreamUri(): string;
  /** Cached **byte** ranges, as reported by the cache. */
  getBufferedRanges(): ByteRange[];
  getBufferedPercent(): number;
  onPlay(currentTimeMs: number): void;
  onPause(): void;
  onSeek(targetTimeMs: number): void;
  onPlaybackEnd(): void;
  onError(error: Error): void;
  /** Subscribe to adapter events (bufferProgress, seekReady, streamReady, etc). */
  on(type: string, listener: (event: unknown) => void): () => void;
  destroy(): void;
}

/** Configuration for creating a player adapter. */
export interface PlayerAdapterConfig {
  /** Enable streaming mode — uses range requests for progressive playback. */
  streaming?: boolean;
  prefetchWindow?: number;
  pauseDownloadOnPause?: boolean;
  resumeDownloadOnPlay?: boolean;
}

/** Memory pressure levels as reported by the OS. */
export type MemoryPressureLevel = "low" | "moderate" | "critical";
