/**
 * Shared TypeDoc settings for the three published npm packages.
 *
 * Each package has its own `typedoc.config.mjs` that spreads this and supplies
 * `entryPoints`, `name` and `out`. Run them via `make gen-api`
 * (`scripts/gen-api.mjs`) rather than directly — the orchestrator is what
 * stitches the output into `website/api/`.
 *
 * Output is Markdown rather than TypeDoc's own HTML so the pages become
 * first-class Docusaurus content: themed, in the sidebar, and in the search
 * index. That works because the site sets `markdown.format: "detect"`, so `.md`
 * parses as CommonMark — generated reference is full of bare `<T>` and
 * `{ ... }`, and MDX would choke on both.
 */
/**
 * Where "Defined in:" links point.
 *
 * TypeDoc would otherwise infer this from the `origin` remote, which is a
 * personal account and 404s for readers. The org is now settled as
 * `MediaCacheDev`; this must stay in step with `organizationName` in
 * `website/docusaurus.config.ts` and `REPO_TREE_URL` in
 * `website/scripts/sync-docs.mjs`, which encode the same repo independently.
 * Override with `MEDIA_CACHE_REPO_URL` to point a local build elsewhere.
 *
 * Until the repo actually moves to that org these links 404 — the remote is
 * still a personal one — so this is correct in advance rather than correct now.
 */
const REPO_URL =
  process.env.MEDIA_CACHE_REPO_URL ?? "https://github.com/MediaCacheDev/media-cache";

export const base = {
  plugin: ["typedoc-plugin-markdown"],

  readme: "none",
  githubPages: false,
  hideGenerator: true,

  // Pin to a branch, not the commit TypeDoc would default to: a sha link 404s
  // until that exact commit is public, and every regeneration would otherwise
  // rewrite all ~600 files with a new sha and produce a useless diff.
  gitRevision: "main",
  sourceLinkTemplate: `${REPO_URL}/blob/{gitRevision}/{path}#L{line}`,

  excludePrivate: true,
  excludeInternal: true,
  excludeExternals: true,
  // Reference generation shouldn't be a second typechecker. `make typecheck`
  // owns that, and failing the docs build on an unrelated type error in a
  // rarely-built entry point would just make the docs skippable.
  skipErrorChecking: true,

  // Source order beats alphabetical here: types.ts groups related types
  // together deliberately, and alphabetising would scatter them.
  sort: ["source-order"],

  // Docusaurus renders its own breadcrumbs and page header, so TypeDoc's would
  // be a duplicated second set.
  hideBreadcrumbs: true,
  hidePageHeader: true,
  // Signatures become syntax-highlighted blocks instead of inline code, which
  // matters for the long generic signatures in this API.
  useCodeBlocks: true,
  expandObjects: true,
  parametersFormat: "table",
  enumMembersFormat: "table",
  interfacePropertiesFormat: "list",
  classPropertiesFormat: "list",
  typeAliasPropertiesFormat: "list",
  typeDeclarationFormat: "list",
};

export default base;
