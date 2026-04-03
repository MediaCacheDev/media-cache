import { defineConfig, build as viteBuild, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const mediaCacheDist = path.resolve(__dirname, '../packages/media-cache/dist');
const swEntry = path.resolve(__dirname, 'src/media-cache-sw.ts');

const aliases: Record<string, string> = {
  'media-cache/video': path.resolve(mediaCacheDist, 'video.js'),
  'media-cache/web': path.resolve(mediaCacheDist, 'web.js'),
  'media-cache/sw': path.resolve(mediaCacheDist, 'sw.js'),
  'media-cache/sw-register': path.resolve(mediaCacheDist, 'sw-register.js'),
  'media-cache': path.resolve(mediaCacheDist, 'index.js'),
};

/**
 * Vite plugin that bundles the Service Worker entry with esbuild during dev.
 * In production, rollupOptions.input handles it instead.
 */
function serviceWorkerDevPlugin(): Plugin {
  let swBundle: string | null = null;

  return {
    name: 'media-cache-sw-dev',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use(async (req, res, next) => {
        if (req.url !== '/media-cache-sw.js') return next();

        if (!swBundle) {
          const result = await viteBuild({
            configFile: false,
            logLevel: 'silent',
            build: {
              write: false,
              lib: { entry: swEntry, formats: ['iife'], name: 'sw' },
              rollupOptions: { output: { inlineDynamicImports: true } },
            },
            resolve: { alias: aliases },
          });
          const output = Array.isArray(result) ? result[0] : result;
          swBundle = (output as any).output[0].code;
        }

        res.setHeader('Content-Type', 'application/javascript');
        res.end(swBundle);
      });

      server.watcher.on('change', (file) => {
        if (file === swEntry) swBundle = null;
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), serviceWorkerDevPlugin()],
  build: {
    outDir: 'dist',
    rollupOptions: {
      input: {
        main: path.resolve(__dirname, 'index.html'),
        'media-cache-sw': swEntry,
      },
      output: {
        entryFileNames: (chunk) => {
          if (chunk.name === 'media-cache-sw') return 'media-cache-sw.js';
          return 'assets/[name]-[hash].js';
        },
      },
    },
  },
  resolve: { alias: aliases },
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
