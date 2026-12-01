#!/usr/bin/env node
/**
 * Copies the iOS setup tooling (the `setup-ios` command and the Podfile
 * transform it shares with the Expo config plugin) from
 * media-cache-react-native into media-cache-capacitor.
 *
 * Neither package depends on the other, and both need the same command for
 * apps on CocoaPods, so the files are copied byte for byte.
 *
 *   node scripts/gen-ios-setup.mjs            # write
 *   node scripts/gen-ios-setup.mjs --check    # verify, exit 1 on drift
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const CHECK = process.argv.includes("--check");

const FILES = ["bin/cli.js", "bin/podfile-sources.js"];
const FROM = "js/react-native";
const TO = "js/capacitor";

let drift = 0;
for (const file of FILES) {
  const source = readFileSync(join(REPO_ROOT, FROM, file), "utf8");
  const target = join(REPO_ROOT, TO, file);
  const current = existsSync(target) ? readFileSync(target, "utf8") : null;
  if (current === source) continue;
  if (CHECK) {
    console.error(`✗ ${TO}/${file} differs from ${FROM}/${file}`);
    drift++;
    continue;
  }
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, source, { mode: 0o755 });
  console.log(`  wrote ${TO}/${file}`);
}

if (drift) {
  console.error("Run `make gen-ios-setup`.");
  process.exit(1);
}
if (CHECK) console.log("✓ iOS setup tooling in sync");
