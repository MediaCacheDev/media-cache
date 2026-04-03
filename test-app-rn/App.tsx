import React, { useMemo } from 'react';
import { Platform, Text } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { CacheProvider, createReactNativeCache } from 'media-cache/react-native';
import { BasicCacheScreen } from './src/screens/BasicCacheScreen';
import { StrategiesScreen } from './src/screens/StrategiesScreen';
import { DownloadsScreen } from './src/screens/DownloadsScreen';
import { EventsScreen } from './src/screens/EventsScreen';
import { VideoStreamingScreen } from './src/screens/VideoStreamingScreen';

const Tab = createBottomTabNavigator();

const TAB_ICONS: Record<string, string> = {
  Cache: '\u{1F4BE}',
  Strategies: '\u{2699}\u{FE0F}',
  Downloads: '\u{2B07}\u{FE0F}',
  Events: '\u{1F4CB}',
  Video: '\u{25B6}\u{FE0F}',
};

function buildCache() {
  const isNative = Platform.OS === 'android' || Platform.OS === 'ios';

  if (isNative) {
    // Native platforms MUST use the native C++ backend — no fallback.
    const { createNativeBackend } = require('media-cache-react-native');
    const nativeBackend = createNativeBackend({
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
  return createReactNativeCache({
    backends: { web: 'js', default: 'js' },
    jsConfig: {
      name: 'mediacache-rn',
      storage: new CacheApiStorageAdapter(),
      maxCacheSize: 100 * 1024 * 1024,
    },
  });
}

export default function App() {
  const cache = useMemo(() => buildCache(), []);

  return (
    <CacheProvider value={cache}>
      <NavigationContainer>
        <Tab.Navigator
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
