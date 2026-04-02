import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
  },
  resolve: {
    alias: {
      'media-cache/video': path.resolve(__dirname, '../packages/media-cache/dist/video.js'),
      'media-cache/web': path.resolve(__dirname, '../packages/media-cache/dist/web.js'),
      'media-cache': path.resolve(__dirname, '../packages/media-cache/dist/index.js'),
    },
  },
  server: {
    proxy: {
      '/video-proxy': {
        target: 'https://download.blender.org',
        changeOrigin: true,
        rewrite: (p) => p.replace(/^\/video-proxy/, ''),
      },
    },
  },
});
