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
import { MediaCache, setAdaptiveLibs } from 'media-cache-capacitor';
import type { CacheConfig, CacheInstance } from 'media-cache-capacitor';
import { DecayEvictionPolicy } from 'media-cache';

import BasicCachePage from './pages/BasicCachePage';
import StrategiesPage from './pages/StrategiesPage';
import DownloadsPage from './pages/DownloadsPage';
import EventsPage from './pages/EventsPage';
import VideoPage from './pages/VideoPage';
import TestRunnerPage from './pages/TestRunnerPage';
import { parseMcTestUrl, testRegistry } from './testRegistry';

interface CacheContextValue {
  cache: CacheInstance;
}

const CacheContext = createContext<CacheContextValue | null>(null);

export function useCache(): CacheInstance {
  const ctx = useContext(CacheContext);
  if (!ctx) throw new Error('CacheContext not initialized');
  return ctx.cache;
}

/**
 * Cache configuration - pluggable per platform.
 *
 * Shared fields apply to all platforms. Platform sections override:
 *   - `web`     → JS engine: pluggable storage, eviction policy, fetcher
 *   - `native`  → C++ core: filesystem-backed, config via serialized params
 *   - `ios`     → iOS-specific overrides (wins over `native`)
 *   - `android` → Android-specific overrides (wins over `native`)
 */
function buildCacheConfig(): CacheConfig {
  const decayConfig = {
    decayHalfLifeMs: 7 * 24 * 60 * 60 * 1000, // 7 days
    sizeWeight: 0.3,
    ageWeight: 0.2,
  };

  const config: CacheConfig = {
    name: 'mediacache_ionic',
    maxSizeBytes: 100 * 1024 * 1024,
    defaultStrategy: 'cache-first',
    logLevel: 'debug',

    // Native (iOS/Android): string shorthand + serializable params → C++ core
    evictionPolicy: 'decay',
    ...decayConfig,
  };

  if (!Capacitor.isNativePlatform()) {
    config.web = {
      storageType: 'cache-api',
      cacheName: 'media-cache',
      evictionPolicy: new DecayEvictionPolicy(decayConfig),
      serviceWorker: {
        scriptUrl: '/media-cache-sw.js',
        waitForControl: true,
      },
    };
  }

  return config;
}

export default function App() {
  const [cache, setCache] = useState<CacheInstance | null>(null);
  const [initError, setInitError] = useState<string | null>(null);
  const cacheConfig = useMemo(() => buildCacheConfig(), []);

  useEffect(() => {
    let created: CacheInstance | null = null;
    // hls.js / dash.js are not bundled by the plugin and cannot be loaded on
    // its behalf, so the app supplies them. Web only: on Capacitor iOS /
    // Android `createPlayer` routes to AVPlayer / ExoPlayer, which parse these
    // formats themselves, and the guard keeps ~1.4 MB of player code out of the
    // native WebView bundle. Dynamic so the guard actually elides it.
    if (Capacitor.getPlatform() === 'web') {
      void Promise.all([import('hls.js'), import('dashjs')]).then(
        ([hls, dashjs]) => setAdaptiveLibs({ hls: hls.default, dash: dashjs }),
      );
    }
    MediaCache.create(cacheConfig)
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
  }, [cacheConfig]);

  // Deep-link dispatch for Maestro e2e: mctest://run/<op-id>.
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
    let sub: { remove: () => void } | null = null;
    const dispatch = (url: string | null | undefined) => {
      if (cancelled) return;
      const opId = parseMcTestUrl(url);
      if (opId) testRegistry.enqueue(opId);
    };
    if (Capacitor.isNativePlatform()) {
      CapApp.getLaunchUrl().then((r) => dispatch(r?.url)).catch(() => {});
      CapApp.addListener('appUrlOpen', (e: URLOpenListenerEvent) => dispatch(e.url))
        .then((handle) => { sub = handle; });
    } else if (typeof window !== 'undefined') {
      (window as unknown as { __mctest: typeof testRegistry }).__mctest = testRegistry;
      dispatch(window.location.href);
    }
    return () => { cancelled = true; sub?.remove(); };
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
    <CacheContext.Provider value={{ cache }}>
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
