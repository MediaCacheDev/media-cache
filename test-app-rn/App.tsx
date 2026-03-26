import React, { useMemo } from 'react';
import { View, Text, StyleSheet } from 'react-native';
import { NavigationContainer } from '@react-navigation/native';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { MediaCache } from 'media-cache-react-native';
import { BasicCacheScreen } from './src/screens/BasicCacheScreen';
import { StrategiesScreen } from './src/screens/StrategiesScreen';
import { DownloadsScreen } from './src/screens/DownloadsScreen';
import { EventsScreen } from './src/screens/EventsScreen';
import { VideoStreamingScreen } from './src/screens/VideoStreamingScreen';

const Tab = createBottomTabNavigator();
const CacheContext = React.createContext<MediaCache | null>(null);
export const useCache = () => React.useContext(CacheContext)!;

const DemoConfig = {
  VIDEO_URL:
    'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
  IMAGE_URLS: [1, 2, 3, 4, 5].map(
    i => `https://picsum.photos/id/${i * 10}/400/300`,
  ),
};
export { DemoConfig };

const TAB_ICONS: Record<string, string> = {
  Cache: '\u{1F4BE}',
  Strategies: '\u{2699}\u{FE0F}',
  Downloads: '\u{2B07}\u{FE0F}',
  Events: '\u{1F4CB}',
  Video: '\u{25B6}\u{FE0F}',
};

export default function App() {
  const cache = useMemo(
    () =>
      new MediaCache({
        name: 'mediacache',
        location: 'cache',
        maxSizeBytes: 100 * 1024 * 1024,
        maxConcurrentDownloads: 6,
        debug: true,
      }),
    [],
  );
  return (
    <CacheContext.Provider value={cache}>
      <NavigationContainer>
        <Tab.Navigator
          screenOptions={({ route }) => ({
            headerShown: true,
            headerStyle: { backgroundColor: '#0f3460' },
            headerTintColor: '#fff',
            tabBarStyle: { backgroundColor: '#16213e', borderTopColor: '#0f3460' },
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
    </CacheContext.Provider>
  );
}
