import type { CacheEntry, ChunkMeta, StorageLayout } from "../../types.js";
import type { IndexAdapter, IndexCapabilities } from "../../index-storage.js";
import { fnv1a64Hex, mirrorPath, flatPathSafe, sanitizeKeySegment } from "../../cache-key.js";
import { DEFAULT_CACHE_NAME } from "../../namespaced-storage.js";

const DEFAULT_DIR_NAME = `${DEFAULT_CACHE_NAME}-index`;
const BLOBS_DIR = "blobs";
const ENTRIES_DIR = "entries";
const CHUNKS_DIR = "chunks";
/** Keep each path segment safely under the ~255-byte filename limit. */
const MAX_SEGMENT_BYTES = 250;

export interface OPFSIndexConfig {
  /** OPFS subdirectory for the index (kept separate from the data dir). */
  directoryName?: string;
  /**
   * How a record's logical key maps to its on-disk filename(s):
   *
   * - `"hashed"` (default): `<fnv1a64-hex(cacheKey)>` - opaque, fixed-length, safe
   *   for any key (URLs, namespaced keys, query strings). No edge cases.
   * - `"mirror"`: sanitized key path as nested folders
   *   (`cdn.example.com/movie/master.m3u8`) - human-inspectable in the DevTools
   *   OPFS panel. Any single segment over the filename-length limit falls back
   *   to a hash for that segment only.
   * - `"flat"`: single directory, basename + `-<8hex>` disambiguator.
   *
   * The logical key is always stored *inside* each file, so the filename need
   * not be reversible - this only affects readability/layout on disk.
   */
  layout?: StorageLayout;
}

/**
 * Granular OPFS index adapter (design §9.4 tier 1/2, §9.6).
 *
 * OPFS is a random-access file backend, so the index is laid out as **one file
 * per record** - a single `putEntry`/`putChunk` writes exactly one file and a
 * `deleteEntry` removes one file, with no whole-index rewrite (unlike the
 * blob-tier `StorageBackedIndexAdapter`, which rewrites one big JSON value per
 * mutation). `MetadataStore` detects `capabilities.granularEntries` and switches
 * to per-entry write-back + `iterate()`-based load automatically.
 *
 * Layout (under `directoryName`, filename derivation per the `layout` option):
 *  - `blobs/<cacheKey→name>`              - tier-0 string KV (sidecars, legacy index blob)
 *  - `entries/<cacheKey→path>`           - tier-1, one JSON `CacheEntry` per key
 *  - `chunks/<parent→path>/<id→name>` - tier-2, one JSON `ChunkMeta` per chunk
 */
export class OPFSIndexAdapter implements IndexAdapter {
  readonly capabilities: IndexCapabilities = {
    granularEntries: true,
    granularChunks: true,
    query: false,
    append: false,
    atomic: false,
  };

  private directoryName: string;
  private layout: StorageLayout;
  private dirPromise: Promise<FileSystemDirectoryHandle> | null = null;
  /** Serialize writes per physical path - OPFS `createWritable` races otherwise. */
  private writeLocks = new Map<string, Promise<unknown>>();

  constructor(config: OPFSIndexConfig = {}) {
    this.directoryName = config.directoryName ?? DEFAULT_DIR_NAME;
    this.layout = config.layout ?? "hashed";
  }

  /**
   * Map a logical key to the relative path segments under a tier dir. With
   * `hashed`/`flat` this is a single segment (flat dir); with `mirror` it's the
   * nested key path, each segment length-guarded with a hash fallback.
   */
  private keySegments(cacheKey: string): string[] {
    switch (this.layout) {
      case "mirror": {
        return mirrorPath(cacheKey, "").split("/").filter(Boolean).map(guardSegment);
      }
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

  /** Map a chunk id to a single safe filename. */
  private chunkFilename(chunkId: string): string {
    return this.layout === "hashed" ? fnv1a64Hex(chunkId) : guardSegment(sanitizeKeySegment(chunkId));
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

  private getDir(): Promise<FileSystemDirectoryHandle> {
    if (!this.dirPromise) {
      this.dirPromise = navigator.storage
        .getDirectory()
        .then((root) => root.getDirectoryHandle(this.directoryName, { create: true }));
    }
    return this.dirPromise;
  }

  /** Walk `topDir/segments…` returning the directory at that path (segments are dirs). */
  private async resolveDir(
    topDir: string,
    segments: string[],
    create: boolean,
  ): Promise<FileSystemDirectoryHandle | null> {
    const root = await this.getDir();
    let dir: FileSystemDirectoryHandle;
    try {
      dir = await root.getDirectoryHandle(topDir, { create });
    } catch (err: any) {
      if (!create && err?.name === "NotFoundError") return null;
      throw err;
    }
    for (const seg of segments) {
      try {
        dir = await dir.getDirectoryHandle(seg, { create });
      } catch (err: any) {
        if (!create && err?.name === "NotFoundError") return null;
        throw err;
      }
    }
    return dir;
  }

  /**
   * Resolve `topDir/segments…` to a `(parentDir, filename)` pair - the last
   * segment is the file, the rest are directories created when `create` is set.
   */
  private async resolveFile(
    topDir: string,
    segments: string[],
    create: boolean,
  ): Promise<{ parent: FileSystemDirectoryHandle; filename: string } | null> {
    const dirSegments = segments.slice(0, -1);
    const filename = segments[segments.length - 1];
    const parent = await this.resolveDir(topDir, dirSegments, create);
    if (!parent) return null;
    return { parent, filename };
  }

  private async readText(dir: FileSystemDirectoryHandle, filename: string): Promise<string | null> {
    try {
      const handle = await dir.getFileHandle(filename);
      const file = await handle.getFile();
      return new TextDecoder().decode(await fileToArrayBuffer(file));
    } catch (err: any) {
      if (err?.name === "NotFoundError") return null;
      throw err;
    }
  }

  private async writeText(dir: FileSystemDirectoryHandle, filename: string, value: string): Promise<void> {
    const handle = await dir.getFileHandle(filename, { create: true });
    const writable = await handle.createWritable();
    // Encode to bytes (BufferSource) - robust across runtimes/mocks vs raw string.
    await writable.write(new TextEncoder().encode(value));
    await writable.close();
  }

  private async removeFile(dir: FileSystemDirectoryHandle, filename: string): Promise<void> {
    try {
      await dir.removeEntry(filename);
    } catch (err: any) {
      if (err?.name !== "NotFoundError") throw err;
    }
  }

  // ── Tier 0 - blob KV (sidecars, legacy index key) ──
  async getBlob(cacheKey: string): Promise<string | null> {
    const loc = await this.resolveFile(BLOBS_DIR, this.keySegments(cacheKey), false);
    if (!loc) return null;
    return this.readText(loc.parent, loc.filename);
  }

  async setBlob(cacheKey: string, value: string): Promise<void> {
    const segments = this.keySegments(cacheKey);
    await this.withLock(`${BLOBS_DIR}/${segments.join("/")}`, async () => {
      const loc = await this.resolveFile(BLOBS_DIR, segments, true);
      await this.writeText(loc!.parent, loc!.filename, value);
    });
  }

  async deleteBlob(cacheKey: string): Promise<void> {
    const segments = this.keySegments(cacheKey);
    await this.withLock(`${BLOBS_DIR}/${segments.join("/")}`, async () => {
      const loc = await this.resolveFile(BLOBS_DIR, segments, false);
      if (loc) await this.removeFile(loc.parent, loc.filename);
    });
  }

  // ── Tier 1 - per-entry records ──
  async getEntry(cacheKey: string): Promise<CacheEntry | null> {
    const loc = await this.resolveFile(ENTRIES_DIR, this.keySegments(cacheKey), false);
    if (!loc) return null;
    const text = await this.readText(loc.parent, loc.filename);
    return text ? (JSON.parse(text) as CacheEntry) : null;
  }

  async putEntry(entry: CacheEntry): Promise<void> {
    const segments = this.keySegments(entry.cacheKey);
    await this.withLock(`${ENTRIES_DIR}/${segments.join("/")}`, async () => {
      const loc = await this.resolveFile(ENTRIES_DIR, segments, true);
      await this.writeText(loc!.parent, loc!.filename, JSON.stringify(entry));
    });
  }

  async deleteEntry(cacheKey: string): Promise<void> {
    const segments = this.keySegments(cacheKey);
    await this.withLock(`${ENTRIES_DIR}/${segments.join("/")}`, async () => {
      const loc = await this.resolveFile(ENTRIES_DIR, segments, false);
      if (loc) await this.removeFile(loc.parent, loc.filename);
    });
  }

  async *iterate(): AsyncIterable<CacheEntry> {
    const root = await this.resolveDir(ENTRIES_DIR, [], false);
    if (!root) return;
    // Recursive walk handles every layout (flat single dir or mirror's nested
    // tree). Snapshot first (no live cursor to invalidate), then read each.
    const files: Array<{ dir: FileSystemDirectoryHandle; name: string }> = [];
    await collectFiles(root, files);
    for (const f of files) {
      const text = await this.readText(f.dir, f.name);
      if (text) yield JSON.parse(text) as CacheEntry;
    }
  }

  // ── Tier 2 - per-chunk records ──
  async putChunk(parentCacheKey: string, chunkId: string, meta: ChunkMeta): Promise<void> {
    const parentSegs = this.keySegments(parentCacheKey);
    const filename = this.chunkFilename(chunkId);
    await this.withLock(`${CHUNKS_DIR}/${parentSegs.join("/")}/${filename}`, async () => {
      const dir = await this.resolveDir(CHUNKS_DIR, parentSegs, true);
      await this.writeText(dir!, filename, JSON.stringify({ chunkId, ...meta }));
    });
  }

  async deleteChunk(parentCacheKey: string, chunkId: string): Promise<void> {
    const parentSegs = this.keySegments(parentCacheKey);
    const filename = this.chunkFilename(chunkId);
    await this.withLock(`${CHUNKS_DIR}/${parentSegs.join("/")}/${filename}`, async () => {
      const dir = await this.resolveDir(CHUNKS_DIR, parentSegs, false);
      if (dir) await this.removeFile(dir, filename);
    });
  }

  async getChunks(parentCacheKey: string): Promise<Record<string, ChunkMeta>> {
    const dir = await this.resolveDir(CHUNKS_DIR, this.keySegments(parentCacheKey), false);
    const out: Record<string, ChunkMeta> = {};
    if (!dir) return out;
    const names: string[] = [];
    for await (const [name, handle] of (dir as any).entries()) {
      if ((handle as { kind: string }).kind === "file") names.push(name);
    }
    for (const name of names) {
      const text = await this.readText(dir, name);
      if (!text) continue;
      const { chunkId, ...meta } = JSON.parse(text) as ChunkMeta & { chunkId: string };
      out[chunkId] = meta;
    }
    return out;
  }
}

/** Replace an over-long path segment with its hash to stay under the FS limit. */
function guardSegment(seg: string): string {
  const safe = seg || "_";
  return byteLength(safe) > MAX_SEGMENT_BYTES ? fnv1a64Hex(seg) : safe;
}

function byteLength(s: string): number {
  return typeof TextEncoder !== "undefined" ? new TextEncoder().encode(s).length : s.length;
}

/** Recursively collect all file entries under `dir` (skips, then recurses, dirs). */
async function collectFiles(
  dir: FileSystemDirectoryHandle,
  out: Array<{ dir: FileSystemDirectoryHandle; name: string }>,
): Promise<void> {
  const subdirs: FileSystemDirectoryHandle[] = [];
  for await (const [name, handle] of (dir as any).entries()) {
    if ((handle as { kind: string }).kind === "file") out.push({ dir, name });
    else subdirs.push(handle as FileSystemDirectoryHandle);
  }
  for (const sd of subdirs) await collectFiles(sd, out);
}

/** Read a File to an ArrayBuffer, falling back to FileReader (jsdom/older). */
function fileToArrayBuffer(file: File): Promise<ArrayBuffer> {
  if (typeof file.arrayBuffer === "function") return file.arrayBuffer();
  return new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(file);
  });
}
