import type {
  CacheStrategy,
  GetOptions,
  StreamingSessionOptions,
  VideoCacheProgressEvent,
  VideoPlaybackEvent,
} from './definitions';

/**
 * What `<media-cache-player>` asks an engine for. The element owns layout -
 * size, bounds, clipping, the overlay / cut-out presentation - and the engine
 * owns playback.
 *
 * @internal
 */
export interface PlayerRequest {
  url: string;
  mimeType?: string;
  /** Native overlay only: above the WebView, or behind it through a cut-out. */
  playerPosition?: 'overlay' | 'behind';
  playbackMode: 'stream' | 'download';
  /** Strategy for the download tier's `get()`. */
  strategy?: CacheStrategy;
  /** Streaming-tier option bundle. */
  options: StreamingSessionOptions;
  muted?: boolean;
  loop?: boolean;
  volume?: number;
  rate?: number;
  onPlayback: (event: VideoPlaybackEvent) => void;
  onCacheProgress: (event: VideoCacheProgressEvent) => void;
}

/** Physical-pixel frame and clip for the native overlay. @internal */
export interface PlayerBounds {
  x: number;
  y: number;
  width: number;
  height: number;
  clipTop?: number;
  clipBottom?: number;
  clipLeft?: number;
  clipRight?: number;
}

/** A playing video, whichever engine runs it. @internal */
export interface PlayerSession {
  readonly playerId: string;
  readonly cacheKey: string;
  play(): Promise<void>;
  pause(): Promise<void>;
  seek(positionMs: number): Promise<void>;
  setFullscreen(fullscreen: boolean): Promise<void>;
  setMuted(muted: boolean): Promise<void>;
  setVolume(volume: number): Promise<void>;
  setRate(rate: number): Promise<void>;
  setLoop(loop: boolean): Promise<void>;
  destroy(): Promise<void>;
  /**
   * Position the native view. Present only on the native engine, whose player
   * is a separate view the element has to keep lined up with itself; a JS
   * engine's `<video>` sits in the element and is laid out by CSS.
   */
  updateBounds?(bounds: PlayerBounds): Promise<void>;
}

/** An engine the element can play through. @internal */
export interface PlayerHost {
  _openPlayer(container: HTMLElement, request: PlayerRequest): Promise<PlayerSession>;
}

/**
 * The `get()` options for a player that downloads, then plays. The option
 * bundle's `cacheKey` carries over so a video keeps its entry whichever tier
 * plays it - including a stream request an engine plays by download.
 *
 * @internal
 */
export function downloadGetOptions(request: PlayerRequest): GetOptions {
  const strategy = request.strategy ?? request.options.strategy;
  const { cacheKey } = request.options;
  return { ...(strategy ? { strategy } : {}), ...(cacheKey ? { cacheKey } : {}) };
}
