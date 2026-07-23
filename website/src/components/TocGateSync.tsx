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
    const sync = () => {
      const links = document.querySelectorAll<HTMLAnchorElement>(
        ".table-of-contents a[href*='#']",
      );
      let anyVisible = false;
      links.forEach((a) => {
        const id = decodeURIComponent(a.hash.slice(1));
        const target = id ? document.getElementById(id) : null;
        // Hide the entry when its heading is EITHER absent from the DOM (e.g. a
        // <PlatformTabs> tab filtered out in multi-select drops its panel — and
        // its headings — entirely) OR still present but nested in a hidden
        // gated block / inactive tab panel. A missing target means "not on this
        // page for the current selection", so it must hide, never show.
        const hidden = !target || !!target.closest("[hidden]");
        const li = a.closest("li");
        if (li) li.style.display = hidden ? "none" : "";
        if (!hidden) anyVisible = true;
      });
      // When every entry is hidden the <ul.table-of-contents__left-border>
      // still paints its left border — a stray vertical line next to an empty
      // menu. Hide the list itself so nothing shows when there's nothing to
      // show. (Pure CSS can't reliably match "all children display:none".)
      document
        .querySelectorAll<HTMLElement>(".table-of-contents")
        .forEach((ul) => {
          ul.style.display = anyVisible ? "" : "none";
        });
    };

    // Run now, and again next frame: the theme's <Tabs> flips panel `hidden`
    // in its own render pass, which may commit AFTER this effect — reading
    // straight away would see the previous selection's visibility (off-by-one).
    sync();
    const raf = requestAnimationFrame(sync);

    // Any later `hidden` toggle inside the article (tab switches that don't
    // change the global platform, version gates, filtered tab strips) re-syncs
    // the TOC without waiting for a selection-dependency change.
    const root =
      document.querySelector(".theme-doc-markdown") ??
      document.querySelector("article") ??
      document.body;
    const observer = new MutationObserver(sync);
    observer.observe(root, {
      attributes: true,
      attributeFilter: ["hidden"],
      subtree: true,
    });

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, [platform.id, multi, checkedIds.join(","), JSON.stringify(versions), location.pathname]);

  return null;
}
