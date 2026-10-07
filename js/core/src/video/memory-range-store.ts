import type { RangeManifestMeta, RangeStore } from "../range-store.js";
import { RangeMap } from "../range-map.js";
import { streamingBehaviourOfOption, streamingFlags } from "../strategy.js";
import type { StrategyOption } from "../types.js";

/**
 * The part of {@link RangeStore} a streaming session reads and writes through.
 * Both the persistent store and {@link MemoryRangeStore} satisfy it.
 */
export type SessionRangeStore = Pick<
  RangeStore,
  "getMeta" | "setMeta" | "readRange" | "writeRange" | "getRangeMap" | "getMissing" | "isComplete"
>;

/** The most a network-only video holds in memory, matching the native `networkOnlyMaxBytes` default. */
export const NETWORK_ONLY_STREAM_MAX_BYTES = 50 * 1024 * 1024;

/**
 * Whether a stream under `strategy` fetches but may keep nothing - the
 * `network-only` case. Such a stream holds its bytes in a
 * {@link MemoryRangeStore} and registers no entry.
 */
export function streamsIntoMemory(strategy: StrategyOption | undefined): boolean {
  const flags = streamingFlags(streamingBehaviourOfOption(strategy));
  return flags.network && !flags.writeCache;
}

interface Fragment {
  fromBytes: number;
  data: Uint8Array;
}

/**
 * The bytes of one network-only video, held in memory and never written.
 *
 * It holds a single resource, so the `key` every method takes (to match
 * {@link RangeStore}) is ignored. The read position is the start of the last
 * read, or whatever {@link setReadCursor} was given. When the bytes held pass
 * `maxBytes`, fragments are dropped furthest-behind the read position first,
 * then furthest-ahead; the fragment just written is never dropped, so one
 * write larger than the cap is still served once.
 */
export class MemoryRangeStore implements SessionRangeStore {
  /** Sorted by `fromBytes`, never overlapping. */
  private fragments: Fragment[] = [];
  private held = new RangeMap();
  private meta: RangeManifestMeta = {};
  private cursor = 0;

  constructor(private readonly maxBytes: number = NETWORK_ONLY_STREAM_MAX_BYTES) {}

  async getMeta(_key: string): Promise<RangeManifestMeta> {
    return { ...this.meta };
  }

  async setMeta(_key: string, meta: RangeManifestMeta): Promise<void> {
    for (const [field, value] of Object.entries(meta)) {
      if (value != null) (this.meta as Record<string, unknown>)[field] = value;
    }
  }

  async writeRange(_key: string, fromBytes: number, data: ArrayBuffer): Promise<void> {
    if (data.byteLength === 0) return;
    const toBytes = fromBytes + data.byteLength;
    const written: Fragment = { fromBytes, data: new Uint8Array(data.slice(0)) };
    const kept: Fragment[] = [];
    for (const f of this.fragments) {
      const fEnd = f.fromBytes + f.data.byteLength;
      if (fEnd <= fromBytes || f.fromBytes >= toBytes) {
        kept.push(f);
        continue;
      }
      if (f.fromBytes < fromBytes) {
        kept.push({ fromBytes: f.fromBytes, data: f.data.subarray(0, fromBytes - f.fromBytes) });
      }
      if (fEnd > toBytes) {
        kept.push({ fromBytes: toBytes, data: f.data.subarray(toBytes - f.fromBytes) });
      }
    }
    kept.push(written);
    kept.sort((a, b) => a.fromBytes - b.fromBytes);
    this.fragments = kept;
    this.held.add(fromBytes, toBytes);
    this.evict(written);
  }

  async readRange(_key: string, fromBytes: number, toBytes: number): Promise<ArrayBuffer | null> {
    if (!this.held.contains(fromBytes, toBytes)) return null;
    this.cursor = fromBytes;
    const out = new Uint8Array(toBytes - fromBytes);
    for (const f of this.fragments) {
      const fEnd = f.fromBytes + f.data.byteLength;
      if (fEnd <= fromBytes) continue;
      if (f.fromBytes >= toBytes) break;
      const from = Math.max(fromBytes, f.fromBytes);
      const to = Math.min(toBytes, fEnd);
      out.set(f.data.subarray(from - f.fromBytes, to - f.fromBytes), from - fromBytes);
    }
    return out.buffer;
  }

  async getRangeMap(_key: string): Promise<RangeMap> {
    return RangeMap.fromJSON(this.held.toJSON());
  }

  async getMissing(_key: string, fromBytes: number, toBytes: number): Promise<ReturnType<RangeMap["getMissing"]>> {
    return this.held.getMissing(fromBytes, toBytes);
  }

  async isComplete(_key: string, totalSize: number): Promise<boolean> {
    return this.held.contains(0, totalSize);
  }

  /** Move the read position eviction measures from (the MSE feed's append frontier). */
  setReadCursor(_key: string, offset: number): void {
    this.cursor = offset;
  }

  /** Bytes currently held. */
  get heldBytes(): number {
    return this.held.getTotalBytes();
  }

  private evict(written: Fragment): void {
    while (this.held.getTotalBytes() > this.maxBytes) {
      const victim = this.furthestBehind(written) ?? this.furthestAhead(written);
      if (!victim) return;
      this.fragments.splice(this.fragments.indexOf(victim), 1);
      this.held.remove(victim.fromBytes, victim.fromBytes + victim.data.byteLength);
    }
  }

  private furthestBehind(written: Fragment): Fragment | undefined {
    return this.fragments.find(
      (f) => f !== written && f.fromBytes + f.data.byteLength <= this.cursor,
    );
  }

  private furthestAhead(written: Fragment): Fragment | undefined {
    for (let i = this.fragments.length - 1; i >= 0; i--) {
      const f = this.fragments[i];
      if (f !== written && f.fromBytes > this.cursor) return f;
    }
    return undefined;
  }
}
