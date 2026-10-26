import { defineConfig } from "tsup";

// The `build` script raises Node's heap to 4 GB. The first config below rolls
// declarations up across 20 entry points in a worker thread, which needs
// somewhere between 2 and 3 GB - more than the default heap on a 7 GB
// two-core CI runner, where it dies with ERR_WORKER_OUT_OF_MEMORY. A dev
// machine has enough RAM to hide this, so the failure only ever shows up in
// CI. Adding entry points here pushes that number up.

export default defineConfig([
  {
    entry: {
      index: "src/index.ts",
      testing: "src/testing.ts",
      video: "src/video/index.ts",
      hls: "src/hls/index.ts",
      dash: "src/dash/index.ts",
      shaka: "src/shaka/index.ts",
      "range-source": "src/range-source/index.ts",
      web: "src/web/index.ts",
      react: "src/react/index.ts",
      node: "src/node/index.ts",
      vue: "src/vue/index.ts",
      svelte: "src/svelte/index.ts",
      preact: "src/preact/index.ts",
      angular: "src/angular/index.ts",
      solid: "src/solid/index.ts",
      "react-native": "src/react-native/index.ts",
      // The engine-free half of the entry above. A separate entry rather than a
      // separate file because Metro bundles by graph, not by file: this is what
      // keeps `MediaCache` out of a C++-engine app's bundle. Splitting
      // puts the shared modules in shared chunks, so both entries hand out the
      // same store and context objects.
      "react-native-hooks": "src/react-native/hooks-entry.ts",
      "react-native-adapters": "src/react-native/adapters/index.ts",
      sw: "src/sw/index.ts",
      "sw-register": "src/sw-register.ts",
    },
    format: ["esm", "cjs"],
    dts: true,
    splitting: true,
    sourcemap: true,
    clean: true,
    treeshake: true,
    minify: false,
    external: ["react", "react-dom", "react-native", "preact", "preact/hooks", "vue", "solid-js", "solid-js/web"],
  },
  {
    entry: { "media-cache.global": "src/global.ts" },
    format: ["iife"],
    globalName: "MediaCache",
    platform: "browser",
    splitting: false,
    sourcemap: true,
    treeshake: true,
    minify: false,
    dts: false,
    clean: false,
    outExtension: () => ({ js: ".js" }),
  },
  {
    entry: { "media-cache.global.min": "src/global.ts" },
    format: ["iife"],
    globalName: "MediaCache",
    platform: "browser",
    splitting: false,
    sourcemap: true,
    treeshake: true,
    minify: true,
    dts: false,
    clean: false,
    outExtension: () => ({ js: ".js" }),
  },
]);
