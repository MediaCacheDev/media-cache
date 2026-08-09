import { base } from "../../typedoc.base.mjs";

/** Rollup builds `dist/` from this single entry; document the source, not the bundle. */
export default {
  ...base,
  name: "media-cache-capacitor",
  out: "../../website/api/media-cache-capacitor",
  entryPoints: ["src/index.ts"],
};
