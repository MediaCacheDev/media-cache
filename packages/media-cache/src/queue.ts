import type { CachedMedia, Priority, QueueState } from "./types.js";

const PRIORITY_ORDER: Record<Priority, number> = {
  high: 0,
  normal: 1,
  low: 2,
  background: 3,
};

interface QueueItem {
  key: string;
  priority: Priority;
  execute: () => Promise<CachedMedia>;
  resolve: (result: CachedMedia) => void;
  reject: (error: Error) => void;
  aborted: boolean;
}

interface InFlightEntry {
  promise: Promise<CachedMedia>;
  subscribers: number;
  controller: AbortController;
}

/**
 * Priority-aware download queue with concurrency limits and request deduplication.
 * Multiple seekers requesting the same resource share a single journey to the server.
 */
export class DownloadQueue {
  /**
   * Internal safety ceiling applied when the caller passes a non-positive
   * `maxConcurrent` (`0`, `-1`, or omitted as `undefined`/`null`). The browser
   * fetch stack already throttles per-host (typically 6 connections under
   * HTTP/1.1, multiplexed under HTTP/2), so 64 is well above what the network
   * stack can usefully drive. Lower values impose a strict app-level cap.
   */
  static readonly UNLIMITED_CONCURRENCY_CAP = 64;

  private queue: QueueItem[] = [];
  private active = 0;
  private maxConcurrent: number;
  private inFlight = new Map<string, InFlightEntry>();
  /** Invoked once per key when a download is actually aborted (last subscriber
   *  cancelled). Lets the cache surface a `downloadCancelled` bus event, at
   *  parity with the C++ core's `DownloadCancelled` emit. */
  private onCancelled?: (key: string) => void;

  constructor(maxConcurrent?: number | null, onCancelled?: (key: string) => void) {
    this.maxConcurrent =
      maxConcurrent != null && maxConcurrent > 0
        ? maxConcurrent
        : DownloadQueue.UNLIMITED_CONCURRENCY_CAP;
    this.onCancelled = onCancelled;
  }

  /**
   * Enqueue a download. If the same key is already in-flight, subscribe to
   * the existing download instead of starting a new one.
   */
  enqueue(
    key: string,
    priority: Priority,
    execute: (signal: AbortSignal) => Promise<CachedMedia>
  ): { promise: Promise<CachedMedia>; cancel: () => void; setPriority: (p: Priority) => void } {
    // Deduplication: if already in-flight, subscribe
    const existing = this.inFlight.get(key);
    if (existing) {
      existing.subscribers++;
      return {
        promise: existing.promise,
        cancel: () => {
          existing.subscribers--;
          if (existing.subscribers <= 0) {
            existing.controller.abort();
            this.inFlight.delete(key);
            this.onCancelled?.(key);
          }
        },
        setPriority: () => {
          // Already running, priority change has no effect
        },
      };
    }

    // Not in-flight — enqueue
    let itemResolve: (result: CachedMedia) => void;
    let itemReject: (error: Error) => void;

    const promise = new Promise<CachedMedia>((resolve, reject) => {
      itemResolve = resolve;
      itemReject = reject;
    });

    const item: QueueItem = {
      key,
      priority,
      execute: () => {
        const controller = new AbortController();
        const entry: InFlightEntry = {
          promise: execute(controller.signal),
          subscribers: 1,
          controller,
        };
        this.inFlight.set(key, entry);
        return entry.promise;
      },
      resolve: itemResolve!,
      reject: itemReject!,
      aborted: false,
    };

    this.insertByPriority(item);
    this.processNext();

    return {
      promise,
      cancel: () => {
        const wasAborted = item.aborted;
        item.aborted = true;
        const entry = this.inFlight.get(key);
        if (entry) {
          entry.subscribers--;
          if (entry.subscribers <= 0) {
            entry.controller.abort();
            this.inFlight.delete(key);
            this.onCancelled?.(key);
          }
        } else if (!wasAborted) {
          // Still queued (never started) — a cancel is still a cancellation.
          this.onCancelled?.(key);
        }
      },
      setPriority: (newPriority: Priority) => {
        item.priority = newPriority;
        this.reorderQueue();
      },
    };
  }

  getState(): QueueState {
    const byPriority: Record<Priority, number> = {
      high: 0,
      normal: 0,
      low: 0,
      background: 0,
    };
    for (const item of this.queue) {
      byPriority[item.priority]++;
    }
    return {
      active: this.active,
      queued: this.queue.length,
      byPriority,
    };
  }

  get pendingCount(): number {
    return this.queue.length;
  }

  get activeCount(): number {
    return this.active;
  }

  /**
   * True if a download for `key` is currently active or queued. Lets eviction
   * protect a resource whose bytes are still being fetched so a size sweep
   * never deletes data mid-download.
   */
  isInFlight(key: string): boolean {
    if (this.inFlight.has(key)) return true;
    return this.queue.some((item) => item.key === key && !item.aborted);
  }

  private insertByPriority(item: QueueItem): void {
    const order = PRIORITY_ORDER[item.priority];
    let insertAt = this.queue.length;
    for (let i = 0; i < this.queue.length; i++) {
      if (PRIORITY_ORDER[this.queue[i].priority] > order) {
        insertAt = i;
        break;
      }
    }
    this.queue.splice(insertAt, 0, item);
  }

  private reorderQueue(): void {
    this.queue.sort(
      (a, b) => PRIORITY_ORDER[a.priority] - PRIORITY_ORDER[b.priority]
    );
  }

  private processNext(): void {
    while (this.active < this.maxConcurrent && this.queue.length > 0) {
      const item = this.queue.shift()!;

      if (item.aborted) {
        item.reject(new Error("Download cancelled"));
        continue;
      }

      this.active++;
      item
        .execute()
        .then((result) => {
          this.inFlight.delete(item.key);
          item.resolve(result);
        })
        .catch((error) => {
          this.inFlight.delete(item.key);
          item.reject(error instanceof Error ? error : new Error(String(error)));
        })
        .finally(() => {
          this.active--;
          this.processNext();
        });
    }
  }
}
