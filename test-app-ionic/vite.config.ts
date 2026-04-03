import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const mediaCacheDist = path.resolve(__dirname, '../packages/media-cache/dist');

export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        'media-cache-sw': path.resolve(__dirname, 'src/media-cache-sw.ts'),
      },
      output: {
        entryFileNames: (chunk) => {
          if (chunk.name === 'media-cache-sw') return 'media-cache-sw.js';
          return 'assets/[name]-[hash].js';
        },
      },
    },
  },
  resolve: {
    alias: {
      'media-cache/video': path.resolve(mediaCacheDist, 'video.js'),
      'media-cache/web': path.resolve(mediaCacheDist, 'web.js'),
      'media-cache/sw': path.resolve(mediaCacheDist, 'sw.js'),
      'media-cache/sw-register': path.resolve(mediaCacheDist, 'sw-register.js'),
      'media-cache': path.resolve(mediaCacheDist, 'index.js'),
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
