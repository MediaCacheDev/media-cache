import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    adapters: "src/adapters/index.ts",
  },
  format: ["esm", "cjs"],
  dts: true,
  splitting: true,
  sourcemap: true,
  clean: true,
  treeshake: true,
  minify: false,
  external: [
    "react",
    "react-native",
    "media-cache-core",
    "media-cache-react",
    "react-native-fs",
    "expo-file-system",
    "@react-native-community/netinfo",
  ],
});
