/**
 * The line every page ends on: copyright, licence, privacy.
 *
 * It stands in for the site footer, which is switched off. The footer's links
 * only repeated the navbar and the sidebar, and as a block below the docs
 * layout it made the page scroll a second time once the sticky sidebar had
 * run out - the sidebar sliding away to reveal it. Rendered at the end of the
 * content column instead, reaching it moves nothing else.
 *
 * The holder matches LICENSE.
 */
import React from "react";
import clsx from "clsx";
import Link from "@docusaurus/Link";

const LICENSE_URL = "https://github.com/MediaCacheDev/media-cache/blob/main/LICENSE";

export default function Colophon({ className }: { className?: string }): React.ReactNode {
  return (
    <footer className={clsx("mc-colophon", className)}>
      <span>© {new Date().getFullYear()} Daniel Kasprowicz</span>
      <span aria-hidden="true">·</span>
      <Link href={LICENSE_URL}>MIT licence</Link>
      <span aria-hidden="true">·</span>
      <Link to="/privacy/">Privacy</Link>
    </footer>
  );
}
