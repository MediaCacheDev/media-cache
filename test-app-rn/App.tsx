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

const activeBridge = (globalThis as any).__createMediaCache ? 'JSI' : 'NativeModule';

const DemoConfig = {
  VIDEO_URL:
    'https://commondatastorage.googleapis.com/gtv-videos-bucket/sample/BigBuckBunny.mp4',
  IMAGE_URLS: [1, 2, 3, 4, 5].map(
    i => `https://picsum.photos/id/${i * 10}/400/300`,
  ),
};
export { DemoConfig };

export default function App() {
  const cache = useMemo(
    () =>
      new MediaCache({
        name: 'mediacache',
        location: 'cache',
        maxSizeBytes: 500 * 1024 * 1024,
        maxConcurrentDownloads: 6,
        debug: true,
      }),
    [],
  );
  return (
    <CacheContext.Provider value={cache}>
      <NavigationContainer>
        <Tab.Navigator
          screenOptions={{
            headerShown: true,
            headerStyle: { backgroundColor: '#0f3460' },
            headerTintColor: '#fff',
            headerRight: () => (
              <View style={bridgeStyles.badge}>
                <Text style={bridgeStyles.text}>{activeBridge}</Text>
              </View>
            ),
            tabBarStyle: { backgroundColor: '#16213e', borderTopColor: '#0f3460' },
            tabBarActiveTintColor: '#e94560',
            tabBarInactiveTintColor: '#888',
          }}>
          <Tab.Screen
            name="Cache"
            component={BasicCacheScreen}
            options={{ tabBarIcon: () => null }}
          />
          <Tab.Screen
            name="Strategies"
            component={StrategiesScreen}
            options={{ tabBarIcon: () => null }}
          />
          <Tab.Screen
            name="Downloads"
            component={DownloadsScreen}
            options={{ tabBarIcon: () => null }}
          />
          <Tab.Screen
            name="Events"
            component={EventsScreen}
            options={{ tabBarIcon: () => null }}
          />
          <Tab.Screen
            name="Video"
            component={VideoStreamingScreen}
            options={{ tabBarIcon: () => null }}
          />
        </Tab.Navigator>
      </NavigationContainer>
    </CacheContext.Provider>
  );
}

const bridgeStyles = StyleSheet.create({
  badge: {
    backgroundColor: activeBridge === 'JSI' ? '#4caf50' : '#ff9800',
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderRadius: 10,
    marginRight: 12,
  },
  text: { color: '#fff', fontSize: 11, fontWeight: '700' },
});
