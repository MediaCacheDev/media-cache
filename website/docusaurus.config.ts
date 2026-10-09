import path from "node:path";
import npm2yarn from "@docusaurus/remark-plugin-npm2yarn";
import type { Config } from "@docusaurus/types";
import type * as Preset from "@docusaurus/preset-classic";
import type { PrismTheme } from "prism-react-renderer";

import { PLAYGROUND_PATH, STAGE_IDS } from "./src/components/playground/routes";

/**
 * A theme that styles nothing, so `src/css/prism-otoe.css` can style
 * everything. See the `prism` block below for why.
 */
const EMPTY_PRISM_THEME: PrismTheme = { plain: {}, styles: [] };

/**
 * ONE docs instance for all platforms. Platform and version are content
 * DIMENSIONS, not separate doc trees:
 *
 *   - The navbar "Platform" dropdown (custom-platformDropdown) drives a
 *     global selection (family / platform / core taxonomy in
 *     src/platforms.ts), synced with `<Tabs groupId="platform">` and the
 *     `<PlatformSection>` blocks inside articles.
 *   - The navbar "Version" dropdown (custom-versionDropdown) shows the
 *     selected platform's publishable-package versions (independent streams;
 *     see versions.env at the repo root). `<Version since/until>` blocks and
 *     `sidebar_custom_props` page gates evaluate against it. The dropdown
 *     hides itself while a package has fewer than two versions.
 *
 * Every page is visible for every platform - only marked fragments and
 * explicitly gated pages are conditional. This replaces the previous
 * one-docs-instance-per-platform setup, where the sidebar hid the other six
 * platforms entirely.
 */
const config: Config = {
  title: "MediaCache",
  tagline:
    "Universal media cache for every platform - stream-while-caching video, images, audio, and any file.",
  favicon: "img/favicon.png",

  future: {
    v4: true,
  },

  // The registered domain. Not cosmetic: every absolute URL is built from it
  // - `og:image`/`twitter:image`, canonical links, and the sitemap - so a
  // wrong value here breaks link previews and canonicalisation while the site
  // itself still looks perfectly fine locally. Was `media-cache.dev`, which
  // matched `organizationName` below but not the domain.
  url: "https://mediacache.dev",
  baseUrl: "/",
  // GitHub Pages serves `/foo/` from `foo/index.html` and 301s `/foo` to it.
  // Left unset, canonical links and the sitemap name `/foo`, so every URL a
  // crawler is given redirects to one it was not told about.
  trailingSlash: true,

  // Structured data (schema.org JSON-LD) on every page, telling search engines
  // this is the documentation site of an open-source library and where its
  // source lives. Per-page titles and descriptions come from front matter.
  headTags: [
    // The colour mobile browsers paint their address bar in: the navbar's, so
    // the bar and the page read as one surface. These are `--otoe-surface` in
    // each variant and have to be kept in step with otoe-theme.css by hand.
    // The media queries are right before any script runs; once it does,
    // ThemeColorSync makes both follow the theme toggle instead.
    {
      tagName: "meta",
      attributes: { name: "theme-color", media: "(prefers-color-scheme: light)", content: "#fbf5e9" },
    },
    {
      tagName: "meta",
      attributes: { name: "theme-color", media: "(prefers-color-scheme: dark)", content: "#14100a" },
    },
    {
      tagName: "script",
      attributes: { type: "application/ld+json" },
      innerHTML: JSON.stringify({
        "@context": "https://schema.org",
        "@graph": [
          {
            "@type": "WebSite",
            "@id": "https://mediacache.dev/#website",
            name: "MediaCache",
            url: "https://mediacache.dev/",
          },
          {
            "@type": "SoftwareSourceCode",
            name: "MediaCache",
            description:
              "Universal media cache for every platform - stream-while-caching video, images, audio, and any file.",
            url: "https://mediacache.dev/",
            codeRepository: "https://github.com/MediaCacheDev/media-cache",
            license: "https://opensource.org/licenses/MIT",
            programmingLanguage: ["TypeScript", "Swift", "Kotlin", "Dart", "C++"],
            runtimePlatform: [
              "Web",
              "iOS",
              "Android",
              "macOS",
              "React Native",
              "Flutter",
              "Capacitor",
              "Electron",
            ],
          },
        ],
      }),
    },
  ],

  // The GitHub owner/repo, which is also the `docusaurus deploy` push target
  // (github.com/<organizationName>/<projectName>) - so a wrong value here fails
  // the deploy outright rather than producing a subtly wrong site. Kept in step
  // with `REPO_URL` in `typedoc.base.mjs` and `REPO_TREE_URL` in
  // `website/scripts/sync-docs.mjs`, which encode the same repo separately.
  organizationName: "MediaCacheDev",
  projectName: "media-cache",

  // Fail the build on any broken internal link - our migration validator.
  onBrokenLinks: "throw",
  onBrokenAnchors: "warn",

  markdown: {
    // .md files parse as CommonMark (GitHub-style), .mdx as MDX. This lets
    // README-derived content (raw `<`, `{`, HTML comments) migrate verbatim.
    format: "detect",
    // ```mermaid fenced blocks (rendered natively on GitHub) become live
    // diagrams on the site via @docusaurus/theme-mermaid.
    mermaid: true,
    hooks: {
      onBrokenMarkdownLinks: "throw",
    },
  },

  i18n: {
    defaultLocale: "en",
    locales: ["en"],
  },

  presets: [
    [
      "classic",
      {
        docs: {
          path: "docs",
          // Docs are the site: `/` is the Configurator (docs/configurator.mdx,
          // slug `/`), and every other page hangs off the root beside it.
          routeBasePath: "/",
          sidebarPath: "./sidebars.ts",
          editUrl: undefined,
          // ```bash npm2yarn fences (plain bash on GitHub) become synced
          // npm / yarn / pnpm / bun tab groups on the site.
          remarkPlugins: [
            [npm2yarn, { sync: true, converters: ["yarn", "pnpm", "bun"] }],
          ],
        },
        blog: false,
        sitemap: {
          // The search results page has no content of its own, and /landing is
          // an unlinked draft - the Configurator at `/` is the home page.
          ignorePatterns: ["/search/**", "/landing/**"],
        },
        theme: {
          // Three layers, in cascade order. `otoe-theme.css` is the style
          // guide's deliverable, kept byte-for-byte as exported so a revised
          // export drops straight in - every correction and adaptation for
          // this site lives in `custom.css`, which loads after it. `fonts.css`
          // is generated by `npm run fonts` and must precede both, since the
          // theme's stacks name the families it declares.
          customCss: [
            "./src/css/fonts.css",
            "./src/css/otoe-theme.css",
            "./src/css/prism-otoe.css",
            "./src/css/custom.css",
          ],
        },
      } satisfies Preset.Options,
    ],
  ],

  plugins: [
    /**
     * `media-cache` is a `file:` dependency, which npm installs as a symlink to
     * js/core. That package has its own React in js/core/node_modules (19.2.4
     * against the site's 19.2.7), and a bare `react` import inside
     * dist/react.js resolves from where the file lives, not from where it was
     * imported - so the playground would get a second React and every hook
     * would throw "Invalid hook call". Pinning both to the site's copy is the
     * standard fix for a linked package in a monorepo.
     */
    function singleReactCopy() {
      return {
        name: "media-cache-single-react",
        configureWebpack() {
          return {
            resolve: {
              alias: {
                react: path.resolve(__dirname, "node_modules/react"),
                "react-dom": path.resolve(__dirname, "node_modules/react-dom"),
              },
              // The core reaches for `fs/promises` behind a
              // `process.versions.node` check, for the Node filesystem
              // adapter. The check is false in a browser and the branch never
              // runs, but the bundler still tries to resolve the specifier and
              // warns on every build.
              fallback: { "fs/promises": false },
            },
          };
        },
      };
    },
    /**
     * `/playground` and one URL per tab (`/playground/video`, …). The tabs are
     * children of a single parent route rather than separate pages: separate
     * pages would remount on every tab switch and throw away the live cache,
     * while leaf routes under one parent each still get prerendered.
     */
    function playgroundRoutes() {
      return {
        name: "media-cache-playground-routes",
        async contentLoaded({ actions }) {
          actions.addRoute({
            path: PLAYGROUND_PATH,
            exact: false,
            component: "@site/src/components/playground/PlaygroundRoute",
            routes: ["", ...STAGE_IDS.map((id) => `/${id}`)].map((suffix) => ({
              path: `${PLAYGROUND_PATH}${suffix}`,
              exact: true,
              component: "@site/src/components/playground/StageRoute",
            })),
          });
        },
      };
    },
    [
      "@docusaurus/plugin-content-docs",
      {
        // Second docs instance for the generated API reference. Kept separate
        // from the guides rather than nested inside them: the tree is ~600
        // machine-written pages that would swamp a hand-curated sidebar, it is
        // regenerated wholesale by `make gen-api`, and it wants its own
        // routeBasePath so `/api` can be linked to directly.
        //
        // Only the Markdown toolchains land here. DocC, Dokka and dartdoc emit
        // HTML into static/api/{swift,kotlin,dart}, which the dev server and
        // the build serve verbatim, and sidebars.api.ts appends a link to each.
        // The two sets of routes are disjoint, so nothing collides in build
        // output.
        id: "api",
        path: "api",
        routeBasePath: "api",
        sidebarPath: "./sidebars.api.ts",
        editUrl: undefined,
        // Generated reference tracks the latest release rather than being
        // versioned alongside the guides - see the launch checklist §4.
        includeCurrentVersion: true,
      },
    ],
  ],

  themes: [
    "@docusaurus/theme-mermaid",
    [
      "@easyops-cn/docusaurus-search-local",
      {
        hashed: true,
        indexBlog: false,
        // Both docs instances are indexed, so a search for a symbol name finds
        // the reference page as well as the prose that mentions it.
        docsRouteBasePath: ["/", "api"],
        highlightSearchTermsOnTargetPage: true,
      },
    ],
  ],

  themeConfig: {
    // Becomes `og:image` + `twitter:image` on every page - the preview card
    // Slack/Facebook/LinkedIn/iMessage render when someone shares a link.
    // Resolved against `url` above into an absolute URL, which is what
    // scrapers require, so `url` being wrong silently breaks every preview.
    // Generated from the logo; replaces the stock Docusaurus card that used
    // to brand every shared link as somebody else's project.
    image: "img/mediacache-social-card.jpg",
    colorMode: {
      respectPrefersColorScheme: true,
    },
    docs: {
      // The Configurator wants the full width, so the sidebar has to be
      // something a reader can put away.
      sidebar: { hideable: true },
    },
    navbar: {
      title: "MediaCache",
      logo: {
        alt: "MediaCache",
        // 256px, downscaled from a 500px original: it renders at 40px (see
        // `.navbar__logo` in custom.css) and the full-size PNG was 284 KB.
        // Same file the README's header uses, so they cannot drift.
        src: "img/mediacache-logo.png",
      },
      items: [
        // Not a docSidebar item: that links to the sidebar's first entry,
        // which is now the Configurator the logo already points at.
        // `/` is docs/configurator.mdx (slug `/`, sidebar_position 0), so the
        // Configurator already is the first docs page. Pointing Docs at it
        // stops the navbar describing one page two ways.
        { to: "/", label: "Docs", position: "left", activeBaseRegex: "^/$" },
        { to: "/playground", label: "Playground", position: "left" },
        { to: "/api", label: "API", position: "left" },
        // Global content-dimension selectors (src/theme/NavbarItem/ComponentTypes.tsx).
        { type: "custom-platformDropdown", position: "right" },
        { type: "custom-versionDropdown", position: "right" },
        {
          href: "https://github.com/MediaCacheDev/media-cache",
          // Rendered as the GitHub mark by `.navbar-github-link` in custom.css.
          // `aria-label` carries the name instead of a visible label, so the
          // icon is still announced; `label` is omitted rather than emptied,
          // since an empty string would render an empty text node next to it.
          "aria-label": "GitHub repository",
          className: "navbar-github-link",
          position: "right",
        },
        {
          href: "https://github.com/sponsors/MediaCacheDev",
          // `html` rather than `label`: a label gets the external-link arrow,
          // and the heart already says where this goes. Lucide's `heart`.
          html:
            '<svg class="navbar-sponsor-heart" viewBox="0 0 24 24" aria-hidden="true">' +
            '<path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3 .5-4.5 2-1.5-1.5-2.74-2-4.5-2A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.05 3 5.5l7 7Z"/>' +
            "</svg><span>Sponsor</span>",
          // The narrow bar shows the heart alone, so the name cannot come
          // from the word.
          "aria-label": "Sponsor MediaCache on GitHub",
          className: "navbar-sponsor-link",
          position: "right",
        },
      ],
    },
    // No `footer`: its links repeated the navbar and sidebar, and below the
    // docs layout it made pages scroll twice. Copyright, licence and privacy
    // close each page's content instead - see src/components/Colophon.tsx.
    prism: {
      /**
       * Deliberately empty, both of them. A `prism-react-renderer` theme is a
       * JavaScript object of literal hex values that Docusaurus writes onto
       * every token as an inline style - which would mean maintaining a second
       * copy of the palette, and inline styles that `prism-otoe.css` would
       * then have to fight. With no styles to apply, the tokens keep their
       * `.token.<type>` classes and the stylesheet colours them from the same
       * `--otoe-*` variables as everything else, switching on `data-theme`
       * with no second theme object at all.
       *
       * Both keys are still required: Docusaurus reads `darkTheme` when the
       * colour mode is dark and would fall back to its default (Palenight)
       * if it were absent, reintroducing inline styles in dark mode only.
       */
      theme: EMPTY_PRISM_THEME,
      darkTheme: EMPTY_PRISM_THEME,
      additionalLanguages: [
        "swift",
        "kotlin",
        "dart",
        "cpp",
        "c",
        "groovy",
        "ruby",
        "bash",
        "json",
        "yaml",
        "cmake",
      ],
    },
  } satisfies Preset.ThemeConfig,
};

export default config;
