import { base } from "../../typedoc.base.mjs";

/**
 * The package ships TypeScript source (`package.json` `main` is
 * `src/index.ts`), so there is a single entry point. `src/index.web.ts` is the
 * web fallback the bundler resolves, not a separate public subpath —
 * documenting it would list every symbol twice.
 */
export default {
  ...base,
  name: "media-cache-react-native",
  out: "../../website/api/media-cache-react-native",
  entryPoints: ["src/index.ts"],
};
