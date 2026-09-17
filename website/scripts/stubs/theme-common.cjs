/**
 * Node-side stand-in for `@docusaurus/theme-common`.
 *
 * `Configurator.tsx` uses exactly one thing from it - `usePrismTheme`, to give
 * the code panels the site's configured Prism theme. The real package cannot be
 * loaded outside a Docusaurus build: its index requires the virtual
 * `@docusaurus/useDocusaurusContext` module (webpack-aliased at build time),
 * and its own `.js` sources contain untransformed JSX. Stubbing the leaf just
 * moves the failure one file along, so the package boundary is the right seam.
 *
 * Nothing in a script renders, so the hook is never called; it returns an empty
 * theme rather than throwing in case that ever stops being true.
 */
function usePrismTheme() {
  return { plain: {}, styles: [] };
}

module.exports = { usePrismTheme };
