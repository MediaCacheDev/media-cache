export default [
  {
    input: 'dist/esm/index.js',
    output: [
      {
        file: 'dist/plugin.js',
        format: 'iife',
        name: 'capacitorMediaCache',
        globals: {
          '@capacitor/core': 'capacitorExports',
          // The core's own script-tag build (`media-cache/global`).
          'media-cache': 'MediaCache',
        },
        sourcemap: true,
        inlineDynamicImports: true,
      },
      {
        file: 'dist/plugin.cjs.js',
        format: 'cjs',
        sourcemap: true,
        inlineDynamicImports: true,
      },
    ],
    // Keep @capacitor/core external (standard Capacitor plugin pattern) AND
    // leave `media-cache` (+ its subpath exports) external so the consumer's
    // installed `media-cache` package is used at runtime instead of bundling a
    // second copy into the plugin's dist. Listed explicitly here to silence
    // rollup's "Unresolved dependencies" warning on every build.
    external: [
      '@capacitor/core',
      /^media-cache(\/|$)/,
    ],
  },
];
