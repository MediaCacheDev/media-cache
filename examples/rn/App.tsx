import React, { useEffect, useState } from 'react';
import { Platform, Text, View, ActivityIndicator, StyleSheet } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { CacheProvider, MediaCache, JsMediaCache } from 'media-cache/react-native';
import { NativeMediaCache, AdaptiveLibsProvider } from 'media-cache-react-native';
import { adaptiveLibs } from './src/adaptive-libs';
import { BasicCacheScreen } from './src/screens/BasicCacheScreen';
import { StrategiesScreen } from './src/screens/StrategiesScreen';
import { DownloadsScreen } from './src/screens/DownloadsScreen';
import { EventsScreen } from './src/screens/EventsScreen';
import { VideoStreamingScreen } from './src/screens/VideoStreamingScreen';
import { AlphaVideoScreen } from './src/screens/AlphaVideoScreen';
import { TestRunnerScreen } from './src/screens/TestRunnerScreen';
import { testRegistry } from './src/testRegistry';

// On RN-Web (Expo Web), expose the test registry on `window` so the
// Playwright suite can drive ops the same way Detox / Maestro drive
// them on native: `window.__mctest.runAndWait('get-miss')`. The
// `runAndWait` helper still updates the testID="result" Text element
// as a side effect, so any DOM-scraping fallback also works. Native
// builds skip this entirely (`Platform.OS` is 'ios' / 'android').
if (Platform.OS === 'web' && typeof window !== 'undefined') {
  (window as unknown as { __mctest: typeof testRegistry }).__mctest = testRegistry;
}

const Tab = createBottomTabNavigator();

const TAB_ICONS: Record<string, string> = {
  Cache: '\u{1F4BE}',
  Strategies: '\u{2699}\u{FE0F}',
  Downloads: '\u{2B07}\u{FE0F}',
  Events: '\u{1F4CB}',
  Video: '\u{25B6}\u{FE0F}',
  Alpha: '\u{2728}',
  Test: '\u{1F9EA}',
};

// Single, non-conditional cache builder. The per-platform factory
// functions are only invoked for the platform that matches the current
// runtime (resolved by `MediaCache.create` via `Platform.OS`), so:
//   - on iOS / Android, the `web:` factory is never called → the
//     web-only `media-cache/web` import inside it is never evaluated.
//   - on web (`react-native-web`), the `ios:` / `android:` factories
//     are never called → `NativeMediaCache.create` is never invoked, even
//     though it is imported. (The web build of `media-cache-react-native`
//     resolves to a stub via the package's `"browser"` field, so the
//     native bridge code is also never bundled.)
async function buildCache(): Promise<MediaCache> {
  return MediaCache.create({
    ios: () =>
      NativeMediaCache.create({
        name: 'mediacache',
        location: 'cache',
        maxSizeBytes: 100 * 1024 * 1024,
        logLevel: 'debug',
      }),
    android: () =>
      NativeMediaCache.create({
        name: 'mediacache',
        location: 'cache',
        maxSizeBytes: 100 * 1024 * 1024,
        logLevel: 'debug',
      }),
    web: () => {
      // Use `require` rather than `await import` here. Metro's
      // production web bundler (Expo SDK 52) splits dynamic
      // `import()` into a separate chunk but the runtime module
      // registry intermittently fails to resolve it ("Requiring
      // unknown module N"); `require` is statically analysed and
      // ends up in the same chunk as App.tsx, which is what we
      // want - `media-cache/web` is small (~7 KB gzipped) and the
      // code path here only runs on web anyway. Equivalent to the
      // pattern Expo's own web tutorials use for platform-specific
      // adapters.
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { CacheApiStorageAdapter } = require('media-cache/web');
      return JsMediaCache.create({
        name: 'mediacache-rn',
        storage: new CacheApiStorageAdapter(),
        maxSizeBytes: 100 * 1024 * 1024,
      });
    },
  });
}

export default function App() {
  const [cache, setCache] = useState<MediaCache | null>(null);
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
  // first render - earlier than any React useEffect could run - and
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
    // hls.js / dash.js for <StreamingVideo> on web. Inert on a device, where
    // the platform player handles HLS and DASH, so it is mounted
    // unconditionally rather than behind a Platform.OS check.
    <AdaptiveLibsProvider value={adaptiveLibs}>
    <CacheProvider value={cache}>
      <NavigationContainer>
        <Tab.Navigator
          initialRouteName="Test"
          screenOptions={({ route }) => ({
            headerShown: true,
            // Seven tabs leave each label too small for Detox to call it visible.
            tabBarButtonTestID: `tab-${route.name.toLowerCase()}`,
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
          <Tab.Screen name="Alpha" component={AlphaVideoScreen} />
        </Tab.Navigator>
      </NavigationContainer>
    </CacheProvider>
    </AdaptiveLibsProvider>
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
