import { Capacitor } from '@capacitor/core';

const URI_SCHEME_RE = /^[a-zA-Z][a-zA-Z\d+\-.]*:/;

/**
 * Turn the absolute path the native side reports into something the WebView
 * can load.
 *
 * The C++ core hands back a bare `std::filesystem::path`, which is what the
 * Kotlin and Swift SDKs want — `BitmapFactory.decodeFile`, `File` and
 * AVFoundation all take one. A WebView reads a path with no scheme as a
 * *relative* URL, so `<img src>` and `fetch()` resolve it against the app
 * origin and get `index.html` back instead of the file. Prepending `file://`
 * does not help either: WKWebView and Android's WebView both refuse a
 * `file://` load from an app-origin page. `Capacitor.convertFileSrc` is the
 * platform's answer — it rewrites the URL onto the local bridge server
 * (`/_capacitor_file_/…`) Capacitor already runs for exactly this.
 *
 * Each segment is percent-encoded because a cache key can contain characters
 * that are not legal in a URL. A space is the common one; a literal `#` or `?`
 * would be worse than a failure, since it would truncate the path instead. The
 * bridge server reads the path back decoded, so this round-trips.
 *
 * On web this is a no-op twice over: the shim hands out `blob:` URLs, which
 * carry a scheme, and `convertFileSrc` is identity off-device.
 */
export function toWebViewSrc(src: string): string {
  // A scheme means someone already decided what this is: a streaming proxy
  // URL, a `blob:` from the web shim, or a path a `cacheWillRead` plugin
  // rewrote.
  if (!src || URI_SCHEME_RE.test(src)) return src;
  if (!src.startsWith('/')) return src;
  const fileUri = `file://${src.split('/').map(encodeURIComponent).join('/')}`;
  return Capacitor.convertFileSrc(fileUri);
}
