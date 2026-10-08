import { mkdir, readFile, writeFile, unlink, readdir, rename } from "node:fs/promises";
import { join } from "node:path";
import { asError } from "../errors.js";
import { silentLog, type Log } from "../logging/index.js";
import type { CacheEntry, ChunkMeta, StorageLayout } from "../types.js";
import type { IndexAdapter, IndexCapabilities } from "../index-storage.js";
import { fnv1a64Hex, mirrorPath, flatPathSafe, sanitizeKeySegment } from "../cache-key.js";

const BLOBS_DIR = "blobs";
const ENTRIES_DIR = "entries";
const CHUNKS_DIR = "chunks";
/** Keep each path segment safely under the ~255-byte filename limit. */
const MAX_SEGMENT_BYTES = 250;

export interface FilesystemIndexOptions {
  /** Directory for the index, kept separate from the data directory. */
  directory: string;
  /**
   * How a record's logical key maps to its on-disk filename(s):
   *
   * - `"hashed"` (default): `<fnv1a64-hex(cacheKey)>` - opaque, fixed-length, safe
   *   for any key (URLs, namespaced keys, query strings). No edge cases.
   * - `"mirror"`: sanitized key path as nested folders - human-inspectable.
   *   Any single segment over the filename-length limit falls back to a hash
   *   for that segment only.
   * - `"flat"`: single directory, basename + `-<8hex>` disambiguator.
   *
   * The logical key is always stored *inside* each file, so the filename need
   * not be reversible - this only affects readability/layout on disk.
   */
  layout?: StorageLayout;
}

/**
 * Granular filesystem index adapter for Node (design §9.4 tier 1/2, §9.6).
 *
 * Without this, a Node cache falls back to `StorageBackedIndexAdapter`, which
 * serialises **the entire index** to JSON and rewrites one file on every flush
 * - so a cache with 10,000 entries pays 10,000 entries of I/O to record that
 * one of them was read. A filesystem is a record store, so the index is laid
 * out as one file per record and a mutation touches only that record.
 *
 * `MetadataStore` detects `capabilities.granularEntries` and switches to
 * per-entry write-back plus `iterate()`-based load automatically.
 *
 * Layout (under `directory`, filename derivation per the `layout` option):
 *  - `blobs/<cacheKey→name>`               - tier-0 string KV (sidecars, legacy blob)
 *  - `entries/<cacheKey→path>`             - tier-1, one JSON `CacheEntry` per key
 *  - `chunks/<parent→path>/<id→name>` - tier-2, one JSON `ChunkMeta` per chunk
 */
export class FilesystemIndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: true,
    query: false,
    append: false,
    atomic: false,
  };

  private dir: string;
  private layout: StorageLayout;
  /** Serialize writes per physical path so concurrent puts cannot interleave. */
  private writeLocks = new Map<string, Promise<unknown>>();

  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "filesystem-index" });
  }

  constructor(options: FilesystemIndexOptions) {
    this.dir = options.directory;
    this.layout = options.layout ?? "hashed";
  }

  /**
   * Map a logical key to relative path segments under a tier dir. With
   * `hashed`/`flat` this is a single segment; with `mirror` it's the nested key
   * path, each segment length-guarded with a hash fallback.
   */
  private keySegments(cacheKey: string): string[] {
    switch (this.layout) {
      case "mirror":
        return mirrorPath(cacheKey, "").split("/").filter(Boolean).map(guardSegment);
      case "flat": {
        const stripped = cacheKey.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
        const parts = stripped.split("/").filter(Boolean);
        const basename = parts.length ? parts[parts.length - 1] : "data";
        return [guardSegment(flatPathSafe(cacheKey, basename))];
      }
      case "hashed":
      default:
        return [fnv1a64Hex(cacheKey)];
    }
  }

  private chunkFilename(chunkId: string): string {
    return this.layout === "hashed"
      ? fnv1a64Hex(chunkId)
      : guardSegment(sanitizeKeySegment(chunkId));
  }

  private pathFor(tier: string, segments: string[]): string {
    return join(this.dir, tier, ...segments);
  }

  private withLock<T>(path: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(path) ?? Promise.resolve();
    const result = prev.then(fn, fn) as Promise<T>;
    const tail = result.then(
      () => {},
      () => {},
    );
    this.writeLocks.set(path, tail);
    void tail.then(() => {
      if (this.writeLocks.get(path) === tail) this.writeLocks.delete(path);
    });
    return result;
  }

  private async readJson<T>(path: string): Promise<T | null> {
    let text: string;
    try {
      text = await readFile(path, "utf8");
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    try {
      return JSON.parse(text) as T;
    } catch (err) {
      // One unparseable record must not take the whole index down on load -
      // the entry is lost and its payload becomes an orphan that `sync()` will
      // find, which is a far better outcome than an empty cache.
      this.log.warn("storage.corrupt", {
        reason: "index-record-unparseable",
        path,
        error: asError(err),
        message: "skipping this record; its payload will be reported as orphaned",
      });
      return null;
    }
  }

  /**
   * Write via temp + rename so a crash can never leave a half-written record
   * that fails to parse on the next load.
   */
  private async writeJson(path: string, value: unknown): Promise<void> {
    await mkdir(join(path, ".."), { recursive: true });
    const tmp = `${path}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
    try {
      await writeFile(tmp, JSON.stringify(value));
      await rename(tmp, path);
    } catch (err) {
      try { await unlink(tmp); } catch { /* best effort */ }
      throw err;
    }
  }

  private async remove(path: string): Promise<void> {
    try {
      await unlink(path);
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
  }

  // ── Tier 0 - blob KV (sidecars, legacy index key) ──
  async getBlob(cacheKey: string): Promise<string | null> {
    try {
      return await readFile(this.pathFor(BLOBS_DIR, this.keySegments(cacheKey)), "utf8");
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async setBlob(cacheKey: string, value: string): Promise<void> {
    const path = this.pathFor(BLOBS_DIR, this.keySegments(cacheKey));
    await this.withLock(path, async () => {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, value);
    });
  }

  async deleteBlob(cacheKey: string): Promise<void> {
    const path = this.pathFor(BLOBS_DIR, this.keySegments(cacheKey));
    await this.withLock(path, () => this.remove(path));
  }

  // ── Tier 1 - per-entry records ──
  async getEntry(cacheKey: string): Promise<CacheEntry | null> {
    return this.readJson<CacheEntry>(this.pathFor(ENTRIES_DIR, this.keySegments(cacheKey)));
  }

  async putEntry(entry: CacheEntry): Promise<void> {
    const path = this.pathFor(ENTRIES_DIR, this.keySegments(entry.cacheKey));
    await this.withLock(path, () => this.writeJson(path, entry));
  }

  async deleteEntry(cacheKey: string): Promise<void> {
    const path = this.pathFor(ENTRIES_DIR, this.keySegments(cacheKey));
    await this.withLock(path, () => this.remove(path));
  }

  async *iterate(): AsyncIterable<CacheEntry> {
    // Snapshot the tree first: `load()` is the only caller and a live cursor
    // over a directory being mutated is not something the fs API promises.
    const files: string[] = [];
    await walk(join(this.dir, ENTRIES_DIR), files);
    for (const file of files) {
      const entry = await this.readJson<CacheEntry>(file);
      if (entry) yield entry;
    }
  }

  // ── Tier 2 - per-chunk records ──
  async putChunk(parentCacheKey: string, chunkId: string, meta: ChunkMeta): Promise<void> {
    const path = join(
      this.pathFor(CHUNKS_DIR, this.keySegments(parentCacheKey)),
      this.chunkFilename(chunkId),
    );
    await this.withLock(path, () => this.writeJson(path, { chunkId, ...meta }));
  }

  async deleteChunk(parentCacheKey: string, chunkId: string): Promise<void> {
    const path = join(
      this.pathFor(CHUNKS_DIR, this.keySegments(parentCacheKey)),
      this.chunkFilename(chunkId),
    );
    await this.withLock(path, () => this.remove(path));
  }

  async getChunks(parentCacheKey: string): Promise<Record<string, ChunkMeta>> {
    const dir = this.pathFor(CHUNKS_DIR, this.keySegments(parentCacheKey));
    const out: Record<string, ChunkMeta> = {};
    let names: string[];
    try {
      names = await readdir(dir);
    } catch (err) {
      if (isNotFound(err)) return out;
      throw err;
    }
    for (const name of names) {
      if (name.includes(".tmp-")) continue;
      const row = await this.readJson<ChunkMeta & { chunkId: string }>(join(dir, name));
      if (!row) continue;
      const { chunkId, ...meta } = row;
      out[chunkId] = meta;
    }
    return out;
  }
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

function guardSegment(seg: string): string {
  const safe = seg || "_";
  return Buffer.byteLength(safe) > MAX_SEGMENT_BYTES ? fnv1a64Hex(seg) : safe;
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, out);
    else if (!entry.name.includes(".tmp-")) out.push(full);
  }
}
