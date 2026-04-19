import React, { useEffect, useState } from 'react';
import { Platform, Text, View, ActivityIndicator, StyleSheet } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { CacheProvider, createReactNativeCache, createJSBackend, type MediaCacheBackend } from 'media-cache/react-native';
import { BasicCacheScreen } from './src/screens/BasicCacheScreen';
import { StrategiesScreen } from './src/screens/StrategiesScreen';
import { DownloadsScreen } from './src/screens/DownloadsScreen';
import { EventsScreen } from './src/screens/EventsScreen';
import { VideoStreamingScreen } from './src/screens/VideoStreamingScreen';
import { TestRunnerScreen } from './src/screens/TestRunnerScreen';

const Tab = createBottomTabNavigator();

const TAB_ICONS: Record<string, string> = {
  Cache: '\u{1F4BE}',
  Strategies: '\u{2699}\u{FE0F}',
  Downloads: '\u{2B07}\u{FE0F}',
  Events: '\u{1F4CB}',
  Video: '\u{25B6}\u{FE0F}',
  Test: '\u{1F9EA}',
};

async function buildCache(): Promise<MediaCacheBackend> {
  const isNative = Platform.OS === 'android' || Platform.OS === 'ios';

  if (isNative) {
    const { createNativeBackend } = require('media-cache-react-native');
    const nativeBackend = await createNativeBackend({
      name: 'mediacache',
      location: 'cache',
      maxSizeBytes: 100 * 1024 * 1024,
      maxConcurrentDownloads: 6,
      debug: true,
    });
    console.log('[MediaCache] Native backend loaded, instanceId:', nativeBackend.cacheInstanceId);

    const cache = createReactNativeCache({
      backends: {
        ios: nativeBackend,
        android: nativeBackend,
        default: nativeBackend,
      },
    });
    console.log('[MediaCache] Resolved backend:', {
      hasGetBufferedRanges: typeof cache.getBufferedRanges === 'function',
      hasTotalSize: typeof cache.getTotalSize === 'function',
      cacheInstanceId: cache.cacheInstanceId,
      platform: Platform.OS,
    });
    return cache;
  }

  // Web: JS backend with Cache API storage
  const { CacheApiStorageAdapter } = require('media-cache/web');
  const jsBackend = createJSBackend({
    name: 'mediacache-rn',
    storage: new CacheApiStorageAdapter(),
    maxCacheSize: 100 * 1024 * 1024,
  });
  return createReactNativeCache({
    backends: { web: jsBackend, default: jsBackend },
  });
}

export default function App() {
  const [cache, setCache] = useState<MediaCacheBackend | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    buildCache()
      .then((c) => { if (!cancelled) setCache(c); })
      .catch((e) => { if (!cancelled) setError(e?.message ?? 'Failed to init cache'); });
    return () => { cancelled = true; };
  }, []);

  // Note: the Detox deep-link handler (`mctestrn://run/<op-id>`) is
  // wired in index.js at module scope so it's attached before the
  // first render — earlier than any React useEffect could run — and
  // therefore cannot race Detox's `device.openURL`. Events that arrive
  // before TestRunnerScreen mounts are queued in `testRegistry`.

  if (error) {
    return (
      <View style={loadStyles.container}>
        <Text style={loadStyles.errorText}>Cache init failed: {error}</Text>
      </View>
    );
  }

  if (!cache) {
    return (
      <View style={loadStyles.container}>
        <ActivityIndicator size="large" color="#e94560" />
        <Text style={loadStyles.loadingText}>Initializing cache...</Text>
      </View>
    );
  }

  return (
    <CacheProvider value={cache}>
      <NavigationContainer>
        <Tab.Navigator
          initialRouteName="Test"
          screenOptions={({ route }) => ({
            headerShown: true,
            headerStyle: { backgroundColor: '#0f3460' },
            headerTintColor: '#fff',
            tabBarStyle: {
              backgroundColor: '#16213e',
              borderTopColor: '#0f3460',
            },
            tabBarActiveTintColor: '#e94560',
            tabBarInactiveTintColor: '#888',
            tabBarIcon: ({ color }) => (
              <Text style={{ fontSize: 18, color }}>
                {TAB_ICONS[route.name] ?? ''}
              </Text>
            ),
          })}>
          {/* Test tab is first so e2e (Detox/Maestro) lands on it directly. */}
          <Tab.Screen name="Test" component={TestRunnerScreen} />
          <Tab.Screen name="Cache" component={BasicCacheScreen} />
          <Tab.Screen name="Strategies" component={StrategiesScreen} />
          <Tab.Screen name="Downloads" component={DownloadsScreen} />
          <Tab.Screen name="Events" component={EventsScreen} />
          <Tab.Screen name="Video" component={VideoStreamingScreen} />
        </Tab.Navigator>
      </NavigationContainer>
    </CacheProvider>
  );
}

const loadStyles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: '#1a1a2e',
    justifyContent: 'center',
    alignItems: 'center',
    gap: 16,
  },
  loadingText: { color: '#888', fontSize: 14 },
  errorText: { color: '#e94560', fontSize: 14, textAlign: 'center', paddingHorizontal: 32 },
});
