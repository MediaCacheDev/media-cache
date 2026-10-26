import { base } from "../../typedoc.base.mjs";

/**
 * One entry point per published subpath, mirroring `tsup.config.ts`.
 *
 * Documenting only `src/index.ts` would hide most of the package: the framework
 * adapters, the service worker, HLS/DASH and the two React Native halves are
 * reachable only through their own subpath, and each becomes its own page here.
 *
 * Keep this list in step with `tsup.config.ts` - `scripts/gen-api.mjs` compares
 * the two and fails the build if a published subpath has no documented entry.
 */
export default {
  ...base,
  name: "media-cache",
  out: "../../website/api/media-cache",
  entryPoints: [
    "src/index.ts",
    "src/testing.ts",
    "src/video/index.ts",
    "src/hls/index.ts",
    "src/dash/index.ts",
    "src/shaka/index.ts",
    "src/range-source/index.ts",
    "src/web/index.ts",
    "src/react/index.ts",
    "src/node/index.ts",
    "src/vue/index.ts",
    "src/svelte/index.ts",
    "src/preact/index.ts",
    "src/angular/index.ts",
    "src/solid/index.ts",
    "src/react-native/index.ts",
    "src/react-native/hooks-entry.ts",
    "src/react-native/adapters/index.ts",
    "src/sw/index.ts",
    "src/sw-register.ts",
  ],
};
