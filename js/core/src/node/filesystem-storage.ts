import {
  mkdir,
  readFile,
  writeFile,
  unlink,
  stat,
  readdir,
  rename,
  copyFile,
  open,
} from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { join, dirname, resolve, sep } from "node:path";
import { asError } from "../errors.js";
import { withTransportTimeouts } from "../transport-timeouts.js";
import { silentLog, type Log } from "../logging/index.js";
import type {
  StorageAdapter,
  StorageLayout,
  StorageWriteOptions,
  DownloadToStorageInit,
  DownloadToStorageResult,
} from "../types.js";
import type { IndexAdapter } from "../index-storage.js";
import { resolvePhysicalPath, flatPathSafe } from "../cache-key.js";
import { FilesystemIndexAdapter } from "./filesystem-index.js";

/** Suffix of the JSON sidecar written next to every entry. */
const META_SUFFIX = ".meta";

/**
 * What the sidecar carries. `cacheKey` is the load-bearing field: every layout is
 * lossy (scheme stripped, `:` → `_`, hierarchy flattened), so a path cannot be
 * turned back into the key that produced it, and `listCacheKeys` has to report exact
 * keys or the namespaced wrapper's `${ns}::` filter drops everything.
 */
interface EntryMeta {
  cacheKey: string;
  contentType?: string;
}

export interface FilesystemStorageOptions {
  /**
   * Base directory for the cache. Required - there is no default, because
   * every candidate is wrong for somebody: a temp dir silently makes the cache
   * ephemeral, and the working directory pollutes the caller's project. Pick
   * one your platform blesses (`app.getPath("userData")` on Electron,
   * `$XDG_CACHE_HOME` on Linux, …).
   */
  directory: string;
  /**
   * On-disk layout for cached entries inside `directory`. Defaults to
   * `"mirror"` so the Node adapter matches the libmediacache C++ engine
   * byte-for-byte: a key like `https://cdn.com/team/img.png` lands at
   * `<directory>/cdn.com/team/img.png`. See `StorageLayout` in the
   * shared types for full semantics.
   */
  layout?: StorageLayout;
}

/**
 * Filesystem-backed storage adapter for Node.js.
 * Writes each cache entry as a file on disk, keyed by a sanitized path.
 *
 * The mapping `cacheKey -> on-disk path` is decided by the configured
 * {@link StorageLayout} (default `"mirror"`):
 *
 *  - `"mirror"`: `<dir>/<sanitised(key-as-path)>` - URL hierarchy preserved
 *    so sibling entries cluster naturally on disk. Matches libmediacache's
 *    `Mirror` layout exactly.
 *  - `"flat"`:   `<dir>/<basename>` (with `-<8-hex>` suffix on collision).
 *  - `"hashed"`: `<dir>/<fnv1a64-hex(cacheKey)>/<basename>` - opaque per-entry
 *    folder, matches libmediacache's `Hashed` layout (legacy default).
 *
 * Each entry is accompanied by a `<file>.meta` JSON sidecar holding the exact
 * cache key and content type, mirroring the OPFS adapter. The key stamp is what
 * makes `listCacheKeys` (and therefore eviction budgets, `clear()` and index sync)
 * correct for URL-shaped keys under a lossy layout.
 */
export class FilesystemStorageAdapter implements StorageAdapter {
  private dir: string;
  private layout: StorageLayout;
  private initializing?: Promise<void>;

  private log: Log = silentLog;

  /** @internal */
  _attachLog(log: Log): void {
    this.log = log.child({ plugin: "filesystem" });
  }

  constructor(options: FilesystemStorageOptions) {
    this.dir = options.directory;
    this.layout = options.layout ?? "mirror";
  }

  /**
   * Memoised rather than flag-guarded: a burst of concurrent first writes would
   * otherwise all see the flag unset and race to create the directory. Callers
   * share one in-flight attempt; a failed one is discarded so the next retries.
   */
  private ensureDir(): Promise<void> {
    if (!this.initializing) {
      this.initializing = mkdir(this.dir, { recursive: true })
        .then(() => undefined)
        .catch((err) => {
          this.initializing = undefined;
          throw err;
        });
    }
    return this.initializing;
  }

  /** The layout's basename for a key - its last path segment. */
  private basename(cacheKey: string): string {
    const stripped = cacheKey.replace(/^https?:\/\//i, "").replace(/^\/+/, "");
    const segments = stripped.split("/").filter(Boolean);
    return segments.length > 0 ? segments[segments.length - 1] : "";
  }

  /** The unsuffixed path the layout maps this key to. */
  private plainPath(cacheKey: string): string {
    return join(this.dir, resolvePhysicalPath(this.layout, cacheKey, this.basename(cacheKey)));
  }

  /** The collision-resolved path, used only when `flat` puts two keys together. */
  private safePath(cacheKey: string): string {
    return join(this.dir, flatPathSafe(cacheKey, this.basename(cacheKey) || "data.bin"));
  }

  /**
   * Where this key's bytes live (or should be written).
   *
   * Only `flat` can be ambiguous: it drops every entry's basename into one
   * directory, so two distinct keys can want the same file. The sidecar records
   * which key actually owns the plain path, and the loser takes the
   * deterministic `-<8-hex>` variant - matching libmediacache, which also uses
   * the plain path until a real collision forces the suffix.
   */
  private async resolveKeyPath(cacheKey: string): Promise<string> {
    const plain = this.plainPath(cacheKey);
    if (this.layout !== "flat") return plain;

    const owner = await this.readMeta(plain);
    if (owner?.cacheKey === cacheKey) return plain;
    if (owner) return this.safePath(cacheKey); // someone else holds the plain path

    // Unstamped: either free, or written by a version that predates sidecars.
    // A pre-sidecar file can only ever be at the plain path, so claiming it is
    // right in both cases - unless we already spilled to the safe path.
    if (await pathExists(plain)) return plain;
    if (await pathExists(this.safePath(cacheKey))) return this.safePath(cacheKey);
    return plain;
  }

  /**
   * Absolute path of the file backing `cacheKey`, whether or not it exists.
   * Not part of {@link StorageAdapter} - this is what lets a Node caller hand
   * the cached bytes to `fs.createReadStream`, a subprocess, or a static file
   * server without copying them through the heap.
   */
  async getFilePath(cacheKey: string): Promise<string> {
    return this.resolveKeyPath(cacheKey);
  }

  /** Base directory this adapter was constructed with. */
  getBaseDir(): string {
    return this.dir;
  }

  private async readMeta(dataPath: string): Promise<EntryMeta | null> {
    try {
      return JSON.parse(await readFile(dataPath + META_SUFFIX, "utf8")) as EntryMeta;
    } catch (err) {
      if (isNotFound(err)) return null;
      // A sidecar we cannot read costs us the exact key and the content type,
      // so listCacheKeys falls back to the lossy path and the SW serves without a
      // type. Worth knowing about; not worth failing the read.
      this.log.warn("storage.corrupt", {
        reason: "meta-sidecar-unreadable",
        path: dataPath + META_SUFFIX,
        error: asError(err),
        message: "falling back to the path-derived key",
      });
      return null;
    }
  }

  private async writeMeta(dataPath: string, meta: EntryMeta): Promise<void> {
    try {
      await writeAtomic(dataPath + META_SUFFIX, Buffer.from(JSON.stringify(meta)));
    } catch (err) {
      // ENOENT means the tree was removed under us - the entry it described is
      // gone too, so there is nothing to warn about.
      if (isNotFound(err)) return;
      // The bytes are already safely on disk; only the key stamp is missing.
      this.log.warn("storage.write_failed", {
        reason: "meta-sidecar",
        cacheKey: meta.cacheKey,
        error: asError(err),
        message: "listCacheKeys will fall back to the path-derived key for this entry",
      });
    }
  }

  async read(cacheKey: string): Promise<ArrayBuffer | null> {
    try {
      const buffer = await readFile(await this.resolveKeyPath(cacheKey));
      return buffer.buffer.slice(
        buffer.byteOffset,
        buffer.byteOffset + buffer.byteLength
      ) as ArrayBuffer;
    } catch (err: unknown) {
      if (isNotFound(err)) return null;
      throw err;
    }
  }

  async write(cacheKey: string, data: ArrayBuffer, options?: StorageWriteOptions): Promise<void> {
    await this.ensureDir();
    const path = await this.resolveKeyPath(cacheKey);
    await mkdir(dirname(path), { recursive: true });
    await writeAtomic(path, Buffer.from(data));
    await this.writeMeta(path, { cacheKey, contentType: options?.contentType });
  }

  /**
   * Random-access write at an absolute offset, growing the file sparsely.
   * This is what lets a video be stored as one growable file
   * (`videoStorageMode: "whole"`) instead of a pile of chunk blobs, and lets
   * partial segments be filled without a read-modify-write cycle.
   */
  async writeAt(cacheKey: string, offset: number, data: ArrayBuffer): Promise<void> {
    await this.ensureDir();
    const path = await this.resolveKeyPath(cacheKey);
    await mkdir(dirname(path), { recursive: true });
    // `r+` requires an existing file; `a+` cannot position writes. Open `r+`
    // and fall back to creating an empty file first.
    let handle;
    try {
      handle = await open(path, "r+");
    } catch (err) {
      if (!isNotFound(err)) throw err;
      handle = await open(path, "w+");
    }
    try {
      await handle.write(Buffer.from(data), 0, data.byteLength, offset);
    } finally {
      await handle.close();
    }
    if (!(await pathExists(path + META_SUFFIX))) {
      await this.writeMeta(path, { cacheKey });
    }
  }

  /** Random-access read - returns what is there, short reads included. */
  async readAt(cacheKey: string, offset: number, length: number): Promise<ArrayBuffer | null> {
    const path = await this.resolveKeyPath(cacheKey);
    let handle;
    try {
      handle = await open(path, "r");
    } catch (err) {
      if (isNotFound(err)) return null;
      throw err;
    }
    try {
      const buf = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buf, 0, length, offset);
      return buf.buffer.slice(buf.byteOffset, buf.byteOffset + bytesRead) as ArrayBuffer;
    } finally {
      await handle.close();
    }
  }

  /**
   * Adopt an existing on-disk file as the cache payload for `cacheKey`. Uses
   * `rename(2)` (atomic when the source and the cache directory live on
   * the same filesystem; falls back to `copyFile` + `unlink` across
   * filesystems when rename fails with `EXDEV`). Rejects sources inside
   * the cache tree to avoid corrupting the index.
   */
  async writeFromPath(
    cacheKey: string,
    srcPath: string,
    options?: StorageWriteOptions & { move?: boolean },
  ): Promise<number> {
    await this.ensureDir();
    const dest = await this.resolveKeyPath(cacheKey);

    const absSrc = resolve(srcPath);
    const absBase = resolve(this.dir);
    if (absSrc === absBase || absSrc.startsWith(absBase + sep)) {
      throw new Error(
        `writeFromPath: source ${srcPath} is inside the cache storage tree`,
      );
    }

    const s = await stat(absSrc);
    if (!s.isFile()) {
      throw new Error(`writeFromPath: ${srcPath} is not a regular file`);
    }

    await mkdir(dirname(dest), { recursive: true });

    // Same-key replace - drop the previous payload first.
    try { await unlink(dest); } catch { /* may not exist */ }

    if (options?.move) {
      try {
        await rename(absSrc, dest);
      } catch (err: unknown) {
        if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") throw err;
        // Cross-filesystem: copy + unlink to preserve move semantics.
        await copyFile(absSrc, dest);
        try { await unlink(absSrc); } catch { /* non-fatal */ }
      }
    } else {
      await copyFile(absSrc, dest);
    }

    await this.writeMeta(dest, { cacheKey, contentType: options?.contentType });
    return s.size;
  }

  /**
   * Rename one key's payload onto another. The engine commits a staged
   * download (`<cacheKey>.part`) this way, so it must be atomic: a crash here must
   * not leave the live entry half-overwritten by a response that never
   * finished verifying.
   */
  async move(srcKey: string, destKey: string): Promise<void> {
    await this.ensureDir();
    const src = await this.resolveKeyPath(srcKey);
    const dest = await this.resolveKeyPath(destKey);
    if (src === dest) return;

    await mkdir(dirname(dest), { recursive: true });
    const meta = await this.readMeta(src);
    try {
      await rename(src, dest);
    } catch (err: unknown) {
      if ((err as NodeJS.ErrnoException)?.code !== "EXDEV") throw err;
      await copyFile(src, dest);
      await unlink(src);
    }
    // The sidecar names its owner, so it cannot simply travel with the bytes.
    await this.writeMeta(dest, { cacheKey: destKey, contentType: meta?.contentType });
    try { await unlink(src + META_SUFFIX); } catch { /* may not exist */ }
  }

  /**
   * Stream a URL straight to disk. The bytes never enter the JS heap, which is
   * the whole point on Node: a cached video is bounded by disk, not by
   * `--max-old-space-size`.
   */
  async downloadToStorage(
    cacheKey: string,
    url: string,
    init: DownloadToStorageInit,
  ): Promise<DownloadToStorageResult> {
    await this.ensureDir();
    const dest = await this.resolveKeyPath(cacheKey);
    await mkdir(dirname(dest), { recursive: true });

    const response = await withTransportTimeouts(fetch, init.timeouts)(url, {
      headers: init.headers,
      signal: init.signal,
    });
    // `for…of` rather than `forEach`: with both lib.dom and @types/node in
    // scope the callback overload resolves untyped.
    const headers: Record<string, string> = {};
    for (const [name, value] of response.headers) {
      headers[name.toLowerCase()] = value;
    }

    // Don't touch the destination on a failure - a 404 body must never land on
    // top of a good cached entry. The engine reads `status` and gives up.
    if (!response.ok || !response.body) {
      await response.body?.cancel().catch(() => {});
      return { size: 0, status: response.status, headers };
    }

    const total = Number(headers["content-length"]) || null;
    let received = 0;
    const tmp = tempPathFor(dest);
    try {
      const source = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
      if (init.onProgress) {
        source.on("data", (chunk: Buffer) => {
          received += chunk.byteLength;
          init.onProgress!(received, total);
        });
      }
      await pipeline(source, createWriteStream(tmp));
      await rename(tmp, dest);
    } catch (err) {
      try { await unlink(tmp); } catch { /* best effort */ }
      throw err;
    }

    await this.writeMeta(dest, { cacheKey, contentType: headers["content-type"] });
    return {
      size: (await stat(dest)).size,
      status: response.status,
      headers,
    };
  }

  async delete(cacheKey: string): Promise<void> {
    const path = await this.resolveKeyPath(cacheKey);
    try {
      await unlink(path);
    } catch (err: unknown) {
      if (!isNotFound(err)) throw err;
    }
    try {
      await unlink(path + META_SUFFIX);
    } catch (err: unknown) {
      if (!isNotFound(err)) {
        this.log.warn("storage.delete_failed", {
          reason: "meta-sidecar",
          cacheKey: cacheKey,
          error: asError(err),
        });
      }
    }
  }

  async exists(cacheKey: string): Promise<boolean> {
    try {
      await stat(await this.resolveKeyPath(cacheKey));
      return true;
    } catch (err) {
      // "Not there" is the answer to the question. Anything else - a permission
      // problem, an I/O error - means we are reporting an absence we did not
      // actually establish, and the entry will be re-downloaded.
      if (!isNotFound(err)) {
        this.log.warn("storage.read_failed", {
          reason: "stat",
          cacheKey: cacheKey,
          error: asError(err),
        });
      }
      return false;
    }
  }

  async getSize(cacheKey: string): Promise<number | null> {
    try {
      const s = await stat(await this.resolveKeyPath(cacheKey));
      return s.size;
    } catch (err) {
      if (!isNotFound(err)) {
        this.log.warn("storage.read_failed", {
          reason: "stat-size",
          cacheKey: cacheKey,
          error: asError(err),
        });
      }
      return null;
    }
  }

  /** The stored `Content-Type`, for the Service Worker / range handler. */
  async readContentType(cacheKey: string): Promise<string | null> {
    const meta = await this.readMeta(await this.resolveKeyPath(cacheKey));
    return meta?.contentType ?? null;
  }

  async listCacheKeys(prefix?: string): Promise<string[]> {
    try {
      const files = await listDataFiles(this.dir);
      const cacheKeys = await Promise.all(
        files.map(async (file) => {
          // Prefer the stamped key: the path alone cannot be reversed into it.
          const meta = await this.readMeta(file);
          return meta?.cacheKey ?? file.slice(this.dir.length + 1);
        }),
      );
      if (!prefix) return cacheKeys;
      return cacheKeys.filter((k) => k.startsWith(prefix));
    } catch (err) {
      // An unreadable directory makes the cache look empty, which sends eviction
      // and index sync down entirely the wrong path.
      this.log.warn("storage.read_failed", {
        reason: "list-keys",
        path: this.dir,
        error: asError(err),
        message: "the cache will appear empty to eviction and index sync",
      });
      return [];
    }
  }

  async getTotalSize(): Promise<number> {
    try {
      const files = await listDataFiles(this.dir);
      let total = 0;
      for (const file of files) {
        // Sidecars are bookkeeping, not payload - charging them to the cache
        // budget would make eviction chase its own overhead.
        total += (await stat(file)).size;
      }
      return total;
    } catch (err) {
      this.log.warn("storage.read_failed", {
        reason: "total-size",
        path: this.dir,
        error: asError(err),
        message: "reporting 0 bytes, which suppresses eviction",
      });
      return 0;
    }
  }

  /** Companion granular index in a sibling `<directory>-index` tree. */
  createIndexAdapter(): IndexAdapter {
    return new FilesystemIndexAdapter({
      directory: `${this.dir}-index`,
      layout: this.layout,
    });
  }
}

function isNotFound(err: unknown): boolean {
  return (err as NodeJS.ErrnoException)?.code === "ENOENT";
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

function tempPathFor(path: string): string {
  return `${path}.tmp-${process.pid.toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

/**
 * Write via a temp file in the same directory, then rename. `rename(2)` is
 * atomic within a filesystem, so a crash leaves either the old bytes or the new
 * ones - never a truncated file that reads back as a corrupt entry.
 */
async function writeAtomic(path: string, data: Buffer): Promise<void> {
  const tmp = tempPathFor(path);
  try {
    await writeFile(tmp, data);
    await rename(tmp, path);
  } catch (err) {
    try { await unlink(tmp); } catch { /* best effort */ }
    throw err;
  }
}

/**
 * Every payload file under `dir`, excluding sidecars and in-flight temp files.
 *
 * A file is only treated as a sidecar when its data file is present alongside
 * it, so a genuine cache key that happens to end in `.meta` still shows up.
 */
async function listDataFiles(dir: string): Promise<string[]> {
  const results: string[] = [];
  await walk(dir, results);
  return results;
}

async function walk(dir: string, out: string[]): Promise<void> {
  let entries;
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  const names = new Set(entries.filter((e) => !e.isDirectory()).map((e) => e.name));
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      await walk(full, out);
      continue;
    }
    if (entry.name.includes(".tmp-")) continue;
    if (entry.name.endsWith(META_SUFFIX) && names.has(entry.name.slice(0, -META_SUFFIX.length))) {
      continue;
    }
    out.push(full);
  }
}
