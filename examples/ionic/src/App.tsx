import React, { createContext, useContext, useState, useEffect, useMemo } from 'react';
import { Redirect, Route } from 'react-router-dom';
import {
  IonApp,
  IonRouterOutlet,
  IonTabs,
  IonTabBar,
  IonTabButton,
  IonIcon,
  IonLabel,
  IonSpinner,
} from '@ionic/react';
import { IonReactRouter } from '@ionic/react-router';
import {
  serverOutline,
  settingsOutline,
  downloadOutline,
  listOutline,
  playOutline,
  flaskOutline,
} from 'ionicons/icons';
import { Capacitor } from '@capacitor/core';
import { App as CapApp, type URLOpenListenerEvent } from '@capacitor/app';
import { MediaCache, NativeMediaCache, JsMediaCache, setAdaptiveLibs } from 'media-cache-capacitor';
import { DecayEvictionPolicy } from 'media-cache';

import BasicCachePage from './pages/BasicCachePage';
import StrategiesPage from './pages/StrategiesPage';
import DownloadsPage from './pages/DownloadsPage';
import EventsPage from './pages/EventsPage';
import VideoPage from './pages/VideoPage';
import TestRunnerPage from './pages/TestRunnerPage';
import { parseMcTestUrl, testRegistry } from './testRegistry';
import { currentEngine, parseEngineUrl, switchEngine, type Engine } from './engine';

interface CacheContextValue {
  cache: MediaCache;
  engine: Engine;
}

const CacheContext = createContext<CacheContextValue | null>(null);

export function useCache(): MediaCache {
  const ctx = useContext(CacheContext);
  if (!ctx) throw new Error('CacheContext not initialized');
  return ctx.cache;
}

/** The engine the app cache runs on: always `'js'` in the browser. */
export function useEngine(): Engine {
  const ctx = useContext(CacheContext);
  if (!ctx) throw new Error('CacheContext not initialized');
  return ctx.engine;
}

/**
 * The app cache, on the engine chosen for this device (see `./engine`).
 *
 * The shared fields mean the same on both engines. Each engine's own fields
 * stay with its factory: the native core takes the eviction policy as a
 * string plus parameters, the JS core takes the policy object.
 */
function createAppCache(engine: Engine): Promise<MediaCache> {
  const decayConfig = {
    decayHalfLifeMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    sizeWeight: 0.3,
    ageWeight: 0.2,
  };
  const shared = {
    name: 'mediacache_ionic',
    maxSizeBytes: 100 * 1024 * 1024,
    strategy: 'cache-first',
    logLevel: 'debug',
  } as const;

  const native = () => NativeMediaCache.create({ ...shared, evictionPolicy: 'decay', ...decayConfig });
  const js = async () => {
    // The Service Worker fronts only the JS engine, and only in the browser:
    // a Capacitor WebView has none for its app scheme.
    if (Capacitor.getPlatform() === 'web') {
      const { registerMediaCacheSW } = await import('media-cache/sw-register');
      await registerMediaCacheSW('/media-cache-sw.js', { waitForControl: true }).catch((err: unknown) =>
        console.warn('[demo] Service Worker registration failed; streaming falls back to MSE', err),
      );
    }
    return JsMediaCache.create({ ...shared, evictionPolicy: new DecayEvictionPolicy(decayConfig) });
  };
  const device = engine === 'js' ? js : native;
  return MediaCache.create({ ios: device, android: device, web: js });
}

export default function App() {
  const [cache, setCache] = useState<MediaCache | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const engine = useMemo(() => currentEngine(), []);

  useEffect(() => {
    let created: MediaCache | null = null;
    // hls.js / dash.js are not bundled by the plugin and cannot be loaded on
    // its behalf, so the app supplies them. Only where the JS engine streams -
    // the browser and Android: the native engine's AVPlayer / ExoPlayer parse
    // these formats themselves, and the JS engine on iOS downloads instead. The
    // guard keeps ~1.4 MB of player code out of the other bundles. Dynamic so
    // the guard actually elides it.
    if (engine === 'js' && Capacitor.getPlatform() !== 'ios') {
      void Promise.all([import('hls.js'), import('dashjs')]).then(
        ([hls, dashjs]) => setAdaptiveLibs({ hls: hls.default, dash: dashjs }),
      );
    }
    createAppCache(engine)
      .then((instance) => {
        created = instance;
        setCache(instance);
      })
      // Render the failure instead of swallowing it. Without this a rejected
      // create() leaves the spinner below on screen forever, and every Maestro
      // flow fails on `"Test Runner" is visible` with no hint as to why - which
      // is indistinguishable from a WebView that never loaded at all.
      .catch((err: unknown) => {
        setInitError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      if (created) created.destroy().catch(() => {});
    };
  }, [engine]);

  // Deep-link dispatch for Maestro e2e: mctest://run/<op-id>, and
  // mctest://engine/<native|js> to rebuild the app cache on the other engine.
  // Bypasses UI scroll/tap so test ops run reliably regardless of
  // button position, label case/wrap, or WKWebView tap races.
  //
  // Web (Playwright): also expose `window.__mctest` so specs can drive
  // the registry directly via `page.evaluate(() => window.__mctest.runAndWait(id))`,
  // which is faster and more deterministic than scraping `data-testid="result"`
  // (the `runAndWait` helper still updates the DOM as a side effect, so the
  // existing UI assertions keep working in parallel).
  useEffect(() => {
    let cancelled = false;
    let sub: { remove: () => Promise<void> } | null = null;
    let rearmTimer: ReturnType<typeof setInterval> | undefined;
    const dispatch = (url: string | null | undefined) => {
      if (cancelled) return;
      // A no-op when already on that engine, so the launch URL that caused
      // the reload does not cause another.
      const nextEngine = parseEngineUrl(url);
      if (nextEngine) switchEngine(nextEngine);
      const opId = parseMcTestUrl(url);
      if (opId) testRegistry.enqueue(opId);
    };
    if (Capacitor.isNativePlatform()) {
      CapApp.getLaunchUrl().then((r) => dispatch(r?.url)).catch(() => {});
      // Capacitor's Android bridge drops every plugin listener when the page
      // starts loading (BridgeWebViewClient.onPageStarted -> bridge.reset()),
      // and on a slow emulator that lands after this effect has registered,
      // so a test's deep link arrives to no listener and the test never runs.
      // The App plugin keeps an unheard appUrlOpen until a listener is added,
      // so re-adding ours for the app's first seconds recovers a link that
      // fell in the gap. Serialised, so there is never more than one listener
      // and a link is never dispatched twice.
      let chain = Promise.resolve();
      const arm = () => {
        chain = chain.then(async () => {
          const previous = sub;
          sub = null;
          await previous?.remove();
          if (cancelled) return;
          const handle = await CapApp.addListener('appUrlOpen', (e: URLOpenListenerEvent) => dispatch(e.url));
          if (cancelled) await handle.remove();
          else sub = handle;
        }).catch(() => {});
      };
      arm();
      let rearms = 0;
      rearmTimer = setInterval(() => {
        if (++rearms >= 10) clearInterval(rearmTimer);
        arm();
      }, 1000);
    } else if (typeof window !== 'undefined') {
      (window as unknown as { __mctest: typeof testRegistry }).__mctest = testRegistry;
      dispatch(window.location.href);
    }
    return () => {
      cancelled = true;
      clearInterval(rearmTimer);
      void sub?.remove();
    };
  }, []);

  if (initError) {
    return (
      <IonApp>
        <div data-testid="init-error" style={{ padding: 16, fontFamily: 'monospace' }}>
          CACHE INIT FAILED: {initError}
        </div>
      </IonApp>
    );
  }

  if (!cache) {
    return (
      <IonApp>
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
          <IonSpinner name="crescent" />
        </div>
      </IonApp>
    );
  }

  return (
    <CacheContext.Provider value={{ cache, engine }}>
      <IonApp>
        <IonReactRouter>
          <IonTabs>
            <IonRouterOutlet>
              <Route exact path="/test" component={TestRunnerPage} />
              <Route exact path="/cache" component={BasicCachePage} />
              <Route exact path="/strategies" component={StrategiesPage} />
              <Route exact path="/downloads" component={DownloadsPage} />
              <Route exact path="/events" component={EventsPage} />
              <Route exact path="/video" component={VideoPage} />
              <Route exact path="/">
                <Redirect to="/test" />
              </Route>
            </IonRouterOutlet>

            <IonTabBar slot="bottom">
              {/* Test tab is first so e2e (Maestro) lands on it directly. */}
              <IonTabButton tab="test" href="/test">
                <IonIcon icon={flaskOutline} />
                <IonLabel>Test</IonLabel>
              </IonTabButton>
              <IonTabButton tab="cache" href="/cache">
                <IonIcon icon={serverOutline} />
                <IonLabel>Cache</IonLabel>
              </IonTabButton>
              <IonTabButton tab="strategies" href="/strategies">
                <IonIcon icon={settingsOutline} />
                <IonLabel>Strategies</IonLabel>
              </IonTabButton>
              <IonTabButton tab="downloads" href="/downloads">
                <IonIcon icon={downloadOutline} />
                <IonLabel>Downloads</IonLabel>
              </IonTabButton>
              <IonTabButton tab="events" href="/events">
                <IonIcon icon={listOutline} />
                <IonLabel>Events</IonLabel>
              </IonTabButton>
              <IonTabButton tab="video" href="/video">
                <IonIcon icon={playOutline} />
                <IonLabel>Video</IonLabel>
              </IonTabButton>
            </IonTabBar>
          </IonTabs>
        </IonReactRouter>
      </IonApp>
    </CacheContext.Provider>
  );
}
