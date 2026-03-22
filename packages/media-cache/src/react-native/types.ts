/**
 * Minimal interface for react-native-fs.
 * We accept only what we use, so consumers are not locked to a specific version.
 */
export interface RNFS {
  CachesDirectoryPath: string;
  DocumentDirectoryPath: string;
  readFile(path: string, encoding: "base64"): Promise<string>;
  writeFile(path: string, content: string, encoding: "base64"): Promise<void>;
  unlink(path: string): Promise<void>;
  exists(path: string): Promise<boolean>;
  stat(path: string): Promise<{ size: number; isDirectory(): boolean }>;
  readDir(path: string): Promise<Array<{ path: string; name: string; isDirectory(): boolean; size: number }>>;
  mkdir(path: string, options?: { NSURLIsExcludedFromBackupKey?: boolean }): Promise<void>;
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
  getInfoAsync(uri: string): Promise<{ exists: boolean; size?: number; isDirectory?: boolean; uri: string }>;
  makeDirectoryAsync(uri: string, options?: { intermediates?: boolean }): Promise<void>;
  readDirectoryAsync(uri: string): Promise<string[]>;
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
  getBufferedRanges(): Array<{ start: number; end: number }>;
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
