import React, { createContext, useContext, useState, useEffect } from 'react';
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
} from 'ionicons/icons';
import { MediaCache } from 'capacitor-media-cache';
import type { CacheConfig } from 'capacitor-media-cache';

import BasicCachePage from './pages/BasicCachePage';
import StrategiesPage from './pages/StrategiesPage';
import DownloadsPage from './pages/DownloadsPage';
import EventsPage from './pages/EventsPage';
import VideoPage from './pages/VideoPage';

interface CacheContextValue {
  cacheId: string;
}

const CacheContext = createContext<CacheContextValue | null>(null);

export function useCacheId(): string {
  const ctx = useContext(CacheContext);
  if (!ctx) throw new Error('CacheContext not initialized');
  return ctx.cacheId;
}

const cacheConfig: CacheConfig = {
  name: 'mediacache_ionic',
  maxSizeBytes: 100 * 1024 * 1024,
  maxConcurrentDownloads: 6,
  debug: true,
};

export default function App() {
  const [cacheId, setCacheId] = useState<string | null>(null);

  useEffect(() => {
    let id: string | null = null;
    MediaCache.create({ config: cacheConfig }).then((result) => {
      id = result.cacheId;
      setCacheId(id);
    });
    return () => {
      if (id) MediaCache.destroy({ cacheId: id }).catch(() => {});
    };
  }, []);

  if (!cacheId) {
    return (
      <IonApp>
        <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: '100vh' }}>
          <IonSpinner name="crescent" />
        </div>
      </IonApp>
    );
  }

  return (
    <CacheContext.Provider value={{ cacheId }}>
      <IonApp>
        <IonReactRouter>
          <IonTabs>
            <IonRouterOutlet>
              <Route exact path="/cache" component={BasicCachePage} />
              <Route exact path="/strategies" component={StrategiesPage} />
              <Route exact path="/downloads" component={DownloadsPage} />
              <Route exact path="/events" component={EventsPage} />
              <Route exact path="/video" component={VideoPage} />
              <Route exact path="/">
                <Redirect to="/cache" />
              </Route>
            </IonRouterOutlet>

            <IonTabBar slot="bottom">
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
