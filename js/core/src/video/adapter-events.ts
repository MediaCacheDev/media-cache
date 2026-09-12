import type { ByteRange } from "../types.js";
import type { TimelineRange } from "./buffer-timeline.js";

/**
 * Events emitted by the streaming player adapter.
 * These flow FROM the cache/adapter TO the player/UI —
 * the return channel that completes the two-way bridge.
 */

export type AdapterEventType =
  | "bufferProgress"
  | "seekReady"
  | "streamReady"
  | "downloadComplete"
  | "stalled"
  | "error";

export interface AdapterBufferProgressEvent {
  type: "bufferProgress";
  bufferedRanges: ByteRange[];
  bufferedPercent: number;
  totalSize: number | null;
  newRange: ByteRange;
  /** Byte ranges mapped to video timeline positions. Present when MP4 metadata is available. */
  bufferedTimeline: TimelineRange[];
}

export interface AdapterSeekReadyEvent {
  type: "seekReady";
  timeMs: number;
  byteOffset: number;
}

export interface AdapterStreamReadyEvent {
  type: "streamReady";
  uri: string;
  initialBufferedPercent: number;
}

export interface AdapterDownloadCompleteEvent {
  type: "downloadComplete";
  totalSize: number;
  uri: string;
}

export interface AdapterStalledEvent {
  type: "stalled";
  timeMs: number;
  missingRange: ByteRange;
}

export interface AdapterErrorEvent {
  type: "error";
  error: Error;
  recoverable: boolean;
}

export type AdapterEvent =
  | AdapterBufferProgressEvent
  | AdapterSeekReadyEvent
  | AdapterStreamReadyEvent
  | AdapterDownloadCompleteEvent
  | AdapterStalledEvent
  | AdapterErrorEvent;

export type AdapterEventListener<T extends AdapterEvent = AdapterEvent> = (
  event: T
) => void;

/**
 * Typed event emitter for adapter-to-player communication.
 */
export class AdapterEventEmitter {
  private listeners = new Map<AdapterEventType, Set<AdapterEventListener>>();

  on<T extends AdapterEvent>(
    type: T["type"],
    listener: AdapterEventListener<T>
  ): () => void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(listener as AdapterEventListener);
    return () => set!.delete(listener as AdapterEventListener);
  }

  emit<T extends AdapterEvent>(event: T): void {
    const set = this.listeners.get(event.type);
    if (!set) return;
    for (const listener of set) {
      try {
        listener(event);
      } catch {
        // Listener errors must never break the adapter
      }
    }
  }

  removeAllListeners(): void {
    this.listeners.clear();
  }
}
