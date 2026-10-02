/**
 * Scrolls to the URL's `#anchor` once its heading is actually on the page.
 *
 * The browser scrolls to a fragment when the page loads, but a heading inside
 * a gated block (`<PlatformSection>` / `<Version>` / an inactive tab) is
 * `hidden` at that moment: the stored or `?platform=` selection is applied
 * after hydration, and only then is the block revealed. Nothing scrolls at
 * that point, so a deep link into platform-specific content - the
 * configurator links into plenty - opens at the top of the page. The dev
 * server has the same gap for every heading, since it renders client-side.
 *
 * Only acts while the page is still at the top, i.e. when nothing else has
 * placed it, and gives up the moment the reader scrolls or after a few
 * seconds - it must never pull the page out from under someone reading.
 */
import { useEffect } from "react";
import { useLocation } from "@docusaurus/router";

const GIVE_UP_MS = 5000;
const READER_INPUT = ["wheel", "touchmove", "keydown", "pointerdown"] as const;

export default function GatedAnchorScroll(): null {
  const { pathname, hash } = useLocation();

  useEffect(() => {
    const id = decodeURIComponent(hash.slice(1));
    if (!id || window.scrollY !== 0) return;

    const scrollIfShown = () => {
      const target = document.getElementById(id);
      if (!target || target.closest("[hidden]")) return;
      stop();
      target.scrollIntoView();
    };

    const observer = new MutationObserver(scrollIfShown);
    // The provider applies `?platform=` in its own effect, which runs after
    // this one, so the gates seen right now may still be the stored
    // selection's.
    const frame = window.requestAnimationFrame(() => {
      observer.observe(document.body, {
        attributes: true,
        attributeFilter: ["hidden"],
        childList: true,
        subtree: true,
      });
      scrollIfShown();
    });
    const timer = window.setTimeout(() => stop(), GIVE_UP_MS);
    function stop() {
      window.cancelAnimationFrame(frame);
      observer.disconnect();
      window.clearTimeout(timer);
      READER_INPUT.forEach((type) => window.removeEventListener(type, stop));
    }

    READER_INPUT.forEach((type) => window.addEventListener(type, stop, { passive: true }));
    return stop;
  }, [pathname, hash]);

  return null;
}
