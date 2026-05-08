/** @jsxImportSource solid-js */
import { render } from "solid-js/web";
import { createSignal, Show, createEffect } from "solid-js";
import { createMediaCache } from "media-cache/core";
import { CacheApiStorageAdapter } from "media-cache/web";
import { createCacheStore } from "media-cache/state-store";
import {
  CacheProvider,
  createCachedMedia,
  createCachedSrc,
  createCachedVideo,
  createCacheState,
  createCacheDownload,
  CachedImage,
} from "media-cache/solid";

declare global {
  interface Window {
    SOLID_READY: boolean;
    setTestUrl: (url: string | null) => void;
    getTestUrl: () => string | null;
    testCache: ReturnType<typeof createMediaCache>;
    testStore: ReturnType<typeof createCacheStore>;
  }
}

const cache = createMediaCache({
  storage: new CacheApiStorageAdapter({ cacheName: `solid-e2e-${Date.now()}` }),
});
const store = createCacheStore(cache);

window.testCache = cache;
window.testStore = store;

function TestCreateCachedMedia() {
  const [url, setUrl] = createSignal<string | null>(null);

  window.setTestUrl = (v) => setUrl(v);
  window.getTestUrl = () => url();

  const media = createCachedMedia(url);

  return (
    <div id="cached-media">
      <span id="cm-status">{media().status}</span>
      <span id="cm-uri">{media().src ?? ""}</span>
      <span id="cm-loading">{String(media().loading)}</span>
      <span id="cm-error">{media().error?.message ?? ""}</span>
    </div>
  );
}

function TestCreateCachedSrc() {
  const [url, setUrl] = createSignal<string | null>(null);

  (window as any).setUriTestUrl = (v: string | null) => setUrl(v);

  const src = createCachedSrc(url);

  return (
    <div id="cached-uri">
      <span id="cu-value">{src() ?? ""}</span>
    </div>
  );
}

function TestCreateCachedVideo() {
  const [url, setUrl] = createSignal<string | null>(null);

  (window as any).setVideoTestUrl = (v: string | null) => setUrl(v);

  const video = createCachedVideo(url);

  return (
    <div id="cached-video">
      <span id="cv-stream-uri">{video().streamUri ?? ""}</span>
      <span id="cv-loading">{String(video().loading)}</span>
      <span id="cv-error">{video().error?.message ?? ""}</span>
    </div>
  );
}

function TestCacheState() {
  const snapshot = createCacheState(store);

  return (
    <div id="cache-state">
      <span id="cs-hits">{snapshot().metrics.cacheHits}</span>
      <span id="cs-misses">{snapshot().metrics.cacheMisses}</span>
      <span id="cs-total">{snapshot().metrics.totalRequests}</span>
      <span id="cs-downloads">{Object.keys(snapshot().downloads).length}</span>
    </div>
  );
}

function TestCachedImageComponent() {
  const [url, setUrl] = createSignal<string | null>(null);

  (window as any).setImageUrl = (v: string | null) => setUrl(v);

  return (
    <div id="cached-image-wrapper">
      <Show when={url()}>
        {(src) => (
          <CachedImage
            source={{ uri: src() }}
            alt="test-image"
            id="cached-img"
            fallback={<span id="img-fallback">loading...</span>}
          />
        )}
      </Show>
    </div>
  );
}

function App() {
  return (
    <CacheProvider value={cache}>
      <TestCreateCachedMedia />
      <TestCreateCachedSrc />
      <TestCreateCachedVideo />
      <TestCacheState />
      <TestCachedImageComponent />
    </CacheProvider>
  );
}

render(() => <App />, document.getElementById("app")!);
window.SOLID_READY = true;
