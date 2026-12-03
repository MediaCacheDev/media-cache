import './src/polyfills';
// Loads the web bundle's split chunks (alpha-video-web imports its demuxer lazily).
// Without it Metro requires a chunk it never fetched: "Requiring unknown module".
import '@expo/metro-runtime';
import { registerRootComponent } from 'expo';
import { Linking } from 'react-native';
import App from './App';
import { parseMcTestUrl, testRegistry } from './src/testRegistry';

// Wire the Detox deep-link handler at module scope - before the first
// render - so we don't miss a `device.openURL` that races the App's
// useEffect (Detox can fire `openURL` as soon as the RN bridge is up,
// which is *earlier* than React reconciling our listener). The registry
// queues ops until TestRunnerScreen registers its table and result
// writer, so early arrivals are flushed, not dropped.
const dispatch = (url) => {
  const opId = parseMcTestUrl(url);
  if (opId) testRegistry.enqueue(opId);
};
Linking.getInitialURL().then(dispatch).catch(() => {});
Linking.addEventListener('url', (e) => dispatch(e.url));

registerRootComponent(App);
