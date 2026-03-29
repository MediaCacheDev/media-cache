import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.mediacache.ionicdemo',
  appName: 'MediaCache Demo',
  webDir: 'dist',
  server: {
    androidScheme: 'https',
  },
};

export default config;
