import { themes as prismThemes } from "prism-react-renderer";
import npm2yarn from "@docusaurus/remark-plugin-npm2yarn";
import type { Config } from "@docusaurus/types";
import type * as Preset from "@docusaurus/preset-classic";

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
 * Every page is visible for every platform — only marked fragments and
 * explicitly gated pages are conditional. This replaces the previous
 * one-docs-instance-per-platform setup, where the sidebar hid the other six
 * platforms entirely.
 */
const config: Config = {
  title: "MediaCache",
  tagline:
    "Universal media cache for every platform — stream-while-caching video, images, audio, and any file.",
  favicon: "img/favicon.ico",

  future: {
    v4: true,
  },

  // TODO: point at the real hosting target before deploying.
  url: "https://media-cache.dev",
  baseUrl: "/",

  organizationName: "media-cache",
  projectName: "media-cache",

  // Fail the build on any broken internal link — our migration validator.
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
        theme: {
          customCss: "./src/css/custom.css",
        },
      } satisfies Preset.Options,
    ],
  ],

  plugins: [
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
        // versioned alongside the guides — see the launch checklist §4.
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
    image: "img/docusaurus-social-card.jpg",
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
        src: "img/logo.svg",
      },
      items: [
        // Not a docSidebar item: that links to the sidebar's first entry,
        // which is now the Configurator the logo already points at.
        { to: "/introduction", label: "Docs", position: "left" },
        { to: "/", label: "Configurator", position: "left", activeBaseRegex: "^/$" },
        { to: "/api", label: "API", position: "left" },
        // Global content-dimension selectors (src/theme/NavbarItem/ComponentTypes.tsx).
        { type: "custom-platformDropdown", position: "right" },
        { type: "custom-versionDropdown", position: "right" },
        {
          href: "https://github.com/media-cache/media-cache",
          label: "GitHub",
          position: "right",
        },
      ],
    },
    footer: {
      style: "dark",
      links: [
        {
          title: "Docs",
          items: [
            { label: "Configurator", to: "/" },
            { label: "Introduction", to: "/introduction" },
            { label: "Quick Start", to: "/getting-started/quick-start" },
            { label: "API reference", to: "/api" },
          ],
        },
        {
          title: "Platforms",
          items: [
            { label: "Web / JS", to: "/getting-started/quick-start?platform=react" },
            { label: "React Native", to: "/getting-started/quick-start?platform=react-native" },
            { label: "Flutter", to: "/getting-started/quick-start?platform=flutter" },
            { label: "iOS / Android", to: "/getting-started/quick-start?platform=ios" },
          ],
        },
        {
          title: "More",
          items: [
            { label: "GitHub", href: "https://github.com/media-cache/media-cache" },
          ],
        },
      ],
      copyright: `Copyright © ${new Date().getFullYear()} MediaCache.`,
    },
    prism: {
      theme: prismThemes.github,
      darkTheme: prismThemes.dracula,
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
