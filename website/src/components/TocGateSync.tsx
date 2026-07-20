/**
 * Hides table-of-contents entries whose target heading sits inside a hidden
 * gated block (`<PlatformSection>` / `<Version>` render with the `hidden`
 * attribute when their gate fails).
 *
 * The TOC is extracted at build time from ALL headings, so without this a
 * platform-gated section leaves a dead entry in the right-hand menu after
 * its heading and body are hidden. Runs as a DOM pass because the TOC and
 * the article body are far apart in the tree; it re-runs whenever the
 * platform / version selection or the route changes — the same triggers
 * that flip the `hidden` attributes.
 */
import { useEffect } from "react";
import { useLocation } from "@docusaurus/router";
import { usePlatform, useSelectedVersionMap } from "@site/src/lib/platform-context";

export default function TocGateSync(): null {
  const { platform, multi, checkedIds } = usePlatform();
  const versions = useSelectedVersionMap(platform);
  const location = useLocation();

  useEffect(() => {
    const links = document.querySelectorAll<HTMLAnchorElement>(
      ".table-of-contents a[href*='#']",
    );
    links.forEach((a) => {
      const id = decodeURIComponent(a.hash.slice(1));
      const target = id ? document.getElementById(id) : null;
      const gatedAway = !!target?.closest("[hidden]");
      const li = a.closest("li");
      if (li) li.style.display = gatedAway ? "none" : "";
    });
  }, [platform.id, multi, checkedIds.join(","), JSON.stringify(versions), location.pathname]);

  return null;
}
