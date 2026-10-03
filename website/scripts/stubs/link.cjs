/**
 * `@docusaurus/Link` for plain Node - see `preload.cjs`.
 *
 * The real module needs the router and the site context, neither of which
 * exists outside a Docusaurus build, and `Colophon.tsx` - rendered by the
 * Configurator - imports it. The smoke scripts never render, so a plain
 * anchor is enough.
 */
const React = require("react");

const Link = ({ to, href, ...rest }) => React.createElement("a", { href: to ?? href, ...rest });

module.exports = Link;
module.exports.default = Link;
