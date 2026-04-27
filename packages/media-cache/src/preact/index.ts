/**
 * Preact bindings for MediaCache.
 *
 * Uses Preact's hooks API (same shape as React hooks).
 * The implementation mirrors media-cache/react but imports from "preact/hooks".
 *
 * Since Preact hooks are API-compatible with React hooks, this module
 * re-implements the bindings using the same patterns.
 */

export { useCachedMedia } from "./use-cached-media.js";
export { useCacheState, useCacheDownload } from "./use-cache-state.js";
export { useCachedVideo } from "./use-cached-video.js";
export { useVideoStream } from "./use-video-stream.js";
export { createMediaCache } from "../media-cache.js";

export type { PreactHooks } from "./types.js";
export type { CachedMediaStatus, UseCachedMediaResult } from "./use-cached-media.js";
export type { UseCachedVideoResult } from "./use-cached-video.js";
export type { VideoStreamOptions, VideoStreamState, UseVideoStreamResult } from "./use-video-stream.js";
export type { MediaCache, CacheRequestOptions, CachedMedia } from "../types.js";
export type { CacheSnapshot, DownloadState } from "../state-store.js";
