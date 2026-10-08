/**
 * One place that decides what goes in {@link CachedMedia.src}.
 *
 * The rule is not "mint a blob unless you can't". `URL.createObjectURL`
 * registers the `Blob` in a process-global registry holding a strong reference
 * until `revokeObjectURL`, and `new Blob([data])` copies - so on a runtime with
 * real files, every `get()` of a cached video copies it into the heap and pins
 * it there (measured: 600 MB resident for three handles on a 200 MB file). For
 * a library whose job is keeping large media *off* the heap, that is backwards.
 *
 * So: a file-backed store names its bytes with a path, the web names them with
 * a blob, and a byte window has no choice but a blob because a path cannot
 * express "bytes 4096-8192".
 */
import type { StorageAdapter } from "./types.js";
import type { Log } from "./logging/index.js";

/**
 * Is this a runtime where a `blob:` URL is the right currency?
 *
 * Deliberately **not** a `typeof URL.createObjectURL === "function"` check.
 * Node has had that function since 16.7, so feature-detecting it resolves true
 * there and does exactly the wrong thing - quietly, with the memory cost above.
 * The presence of the function is evidence of nothing; what matters is whether
 * we are somewhere a `blob:` URL can be handed to a player or an `<img>`.
 */
export function isWebRuntime(): boolean {
  if (typeof document !== "undefined") return true;
  // Workers and Service Workers have no `document` but do consume blob URLs.
  return typeof WorkerGlobalScope !== "undefined";
}

const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;

/**
 * Turn an absolute path into a `file://` URI, matching what the React Native
 * binding already does for its native backend.
 *
 * Each segment is encoded separately so that spaces and `#` survive without
 * the separators being mangled. A value that already carries a scheme is left
 * alone: something upstream - a streaming proxy, a `cacheWillRead` plugin -
 * has already decided what it is.
 */
export function toFileUri(path: string): string {
  if (!path || URI_SCHEME_RE.test(path)) return path;
  if (!path.startsWith("/")) return path;
  return `file://${path.split("/").map(encodeURIComponent).join("/")}`;
}

/**
 * Mint a blob URL for a **byte window** - a ranged read or a manifest member.
 *
 * Unlike the whole-entry case this has no alternative: `src` is a `string`, a
 * `Blob` is not one, and no path can name "bytes X to Y" of a file that may
 * itself be spread across chunks. The memory cost is bounded by the window
 * rather than the whole asset, which is what makes it acceptable here and not
 * for a whole file.
 *
 * Throws rather than degrading. The caller asked for a window and the only way
 * to name one is missing, so a `src` that silently points at the network would
 * be worse than a stop. On any supported runtime this cannot happen: the
 * package's floor is `node >= 18`, where `Blob` and `URL.createObjectURL` are
 * both global.
 */
export function blobSrcForWindow(
  bytes: ArrayBuffer,
  contentType: string,
  what: string,
): string {
  if (typeof URL.createObjectURL !== "function" || typeof Blob !== "function") {
    throw new Error(
      `media-cache: cannot produce a \`src\` for ${what} - this runtime has no ` +
        `URL.createObjectURL. A byte range has no file path to point at, so there ` +
        `is no fallback. Read the bytes with \`.data()\` instead, or run somewhere ` +
        `with the Blob APIs (any browser, or Node 18+).`,
    );
  }
  return URL.createObjectURL(new Blob([bytes], { type: contentType }));
}

/** Adapters that have already reported having no `src` to offer. */
const warnedAdapters = new WeakSet<object>();

/** Blob URLs minted by {@link objectUrlFor}, keyed by the result that owns one. */
const mintedObjectUrls = new WeakMap<object, Promise<string>>();

/**
 * Back {@link CachedMedia.objectUrl} - a blob URL over the cached bytes, minted
 * on demand and at most once per result.
 *
 * This is the escape hatch for the case with no other answer: memory storage
 * off the web, where the bytes live in a heap `Map` and have no path. It is a
 * method rather than a lazy `src` getter on purpose. A getter would allocate
 * invisibly - a `console.log`, a spread, a `structuredClone` or a test's
 * deep-equal would each pin a copy of the asset - and it would not even be
 * lazy, because the download handle reads `src` on every resolution.
 *
 * Memoised so that calling it twice hands back the same URL and a single
 * revoke is enough; `Handle.release()` does that revoke for you.
 */
export function objectUrlFor(
  owner: object,
  readBytes: () => Promise<ArrayBuffer>,
  contentType: string,
): Promise<string> {
  const existing = mintedObjectUrls.get(owner);
  if (existing) return existing;

  const minted = readBytes().then((bytes) => blobSrcForWindow(bytes, contentType, "objectUrl()"));
  // Cache the promise, not the resolved value, so concurrent callers share one
  // blob rather than racing to mint two and leaking the loser.
  mintedObjectUrls.set(owner, minted);
  // A failed mint should not be remembered as the answer forever.
  void minted.catch(() => mintedObjectUrls.delete(owner));
  return minted;
}

/** The blob URL `owner` minted, if it ever did. Used to revoke on release. */
export function mintedObjectUrlFor(owner: object): Promise<string> | undefined {
  return mintedObjectUrls.get(owner);
}

/** The absolute path backing `cacheKey`, or null when the adapter has no files. */
export async function filePathFor(
  storage: Pick<StorageAdapter, "getFilePath">,
  cacheKey: string,
): Promise<string | null> {
  if (typeof storage.getFilePath !== "function") return null;
  try {
    return (await storage.getFilePath(cacheKey)) ?? null;
  } catch {
    // An adapter that cannot name the file just isn't file-backed for our
    // purposes; the caller falls through to the next branch.
    return null;
  }
}

/**
 * `src` for a whole cached entry, given a storage adapter that may or may not
 * be file-backed and a runtime that may or may not be the web.
 *
 * `webFallback` is what to use on the web, where the caller decides whether it
 * can afford to read the bytes and blob them (the handle path does; the hot
 * `get()` path returns the key and lets the handle upgrade it lazily).
 */
export async function resolveWholeEntrySrc(opts: {
  storage: Pick<StorageAdapter, "getFilePath">;
  cacheKey: string;
  webFallback: string;
  log: Log;
}): Promise<string> {
  const path = await filePathFor(opts.storage, opts.cacheKey);
  if (path) return toFileUri(path);

  if (isWebRuntime()) return opts.webFallback;

  // Off the web with nothing on disk - memory storage on Node or React Native.
  // There is no honest URL for bytes that live only in a heap `Map`: returning
  // the cache key hands back the origin URL, so binding it re-downloads the
  // thing we just cached, and reports a cache hit while doing it.
  //
  // Warned once per adapter, not once per `get()`. Memory is the default off
  // the web, so this condition is not an anomaly to flag repeatedly - it is a
  // property of the configuration, and a record on every read would drown the
  // log it is trying to draw attention to.
  if (!warnedAdapters.has(opts.storage)) {
    warnedAdapters.add(opts.storage);
    opts.log.warn("storage.src_unavailable", {
      cacheKey: opts.cacheKey,
      message:
        "no `src` for cached entries: storage is not file-backed and this runtime " +
        "is not the web, so there is no URL that points at the bytes. Read them " +
        "with `.data()`, call `.objectUrl()` if you need a URL, or configure a " +
        "file-backed adapter (`FilesystemStorageAdapter` on Node). Warned once " +
        "per storage adapter.",
    });
  }
  return "";
}
