/**
 * `@docusaurus/useBaseUrl` for plain Node - see `preload.cjs`.
 *
 * The real module is virtual: webpack aliases the specifier at build time, so
 * Node cannot resolve it, and `Hero.tsx` importing it would break the smoke
 * scripts before they generate a line. The site is served from `/`, so the
 * identity function is also what the real hook returns there.
 */
const useBaseUrl = (url) => url;

module.exports = useBaseUrl;
module.exports.default = useBaseUrl;
