/**
 * Makes `Configurator.tsx` importable from plain Node, for the smoke scripts.
 *
 * The module pulls in `@docusaurus/theme-common` for `usePrismTheme`, and that
 * package cannot load outside a Docusaurus build: its index requires the
 * virtual `@docusaurus/useDocusaurusContext` module (which webpack aliases at
 * build time and Node cannot resolve) and its own `.js` sources ship
 * untransformed JSX. So requiring `Configurator.tsx` threw before a single
 * template was generated - which is how both `smoke:templates` and
 * `check:hocs` silently stopped running.
 *
 * Redirecting the package boundary rather than the leaf matters: stubbing
 * `useDocusaurusContext` alone just moves the failure to the next file in
 * theme-common.
 *
 * The mapping has to happen in CJS resolution rather than through tsconfig
 * `paths` or an ESM `module.register` hook: tsx transpiles to CJS here, and it
 * only applies path mappings to requests originating inside the project, while
 * this one comes from `node_modules`.
 *
 * Scoped as narrowly as possible: exactly one specifier, and only in processes
 * that opt in by preloading this file.
 */
const path = require("node:path");
const Module = require("node:module");

const STUBS = {
  "@docusaurus/theme-common": path.join(__dirname, "theme-common.cjs"),
  // Virtual for the same reason, and reached through `Hero.tsx`.
  "@docusaurus/useBaseUrl": path.join(__dirname, "use-base-url.cjs"),
  // Reached through `Colophon.tsx`.
  "@docusaurus/Link": path.join(__dirname, "link.cjs"),
};

const originalResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  const stub = STUBS[request];
  if (stub) return stub;
  return originalResolve.call(this, request, ...rest);
};
