import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'dev.mediacache.ionicdemo',
  appName: 'MediaCache Demo',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
  android: {
    // The page is https://localhost and the test server is plain http on
    // 10.0.2.2, so the JS engine's fetches are mixed content. The native
    // engine fetches outside the WebView and never needs this.
    allowMixedContent: true,
  },
};

export default config;
