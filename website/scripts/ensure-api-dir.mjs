#!/usr/bin/env node
/**
 * Guarantee the `api/` docs instance has something to load.
 *
 * The generated API reference is gitignored (~30 MB of derived files across
 * five toolchains - see scripts/gen-api.mjs), so on a fresh clone `website/api`
 * does not exist and Docusaurus fails with "The docs folder does not exist for
 * version current", which says nothing about how to fix it.
 *
 * This runs from `prestart`/`prebuild` and drops in a placeholder landing page
 * when the directory is missing, so the site always builds. `make gen-api`
 * overwrites the placeholder with the real index; `make docs` does both in
 * order and is the intended entry point.
 *
 * Deliberately does nothing when the directory already exists - it must never
 * clobber generated output.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SITE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const API_DIR = path.join(SITE, "api");

if (fs.existsSync(API_DIR)) {
  process.exit(0);
}

fs.mkdirSync(API_DIR, { recursive: true });
fs.writeFileSync(
  path.join(API_DIR, "index.md"),
  `---
title: API reference
description: Generated API reference for every published media-cache package.
sidebar_position: 0
---

# API reference

:::note[Not generated yet]

The generated reference is not in this checkout yet.

:::

It is built from the source of each published package by five separate
toolchains - TypeDoc, Doxygen, DocC, Dokka and dartdoc - and the output is
gitignored rather than committed, so it has to be generated once locally:

\`\`\`bash
make gen-api     # just the reference
make docs        # sync the guides, generate the reference, build the site
\`\`\`

Run \`make gen-api-list\` to see which generators your machine can run. Any that
are missing a toolchain are skipped rather than failing the build.
`,
);

console.log("ensure-api-dir: wrote website/api/index.md placeholder (run `make gen-api` for the real thing).");
