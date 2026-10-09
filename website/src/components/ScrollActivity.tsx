/**
 * Marks whatever is scrolling - the page or any inner scroller - with a
 * `data-scrolling` attribute while it moves and for a moment after, so the
 * themed scrollbars (custom.css, Scrollbars) can stay invisible until used.
 *
 * `scroll` does not bubble, so one capturing listener on the document sees
 * every scroller; the page's own scroll arrives with the document as target
 * and is recorded on <html>, where the root scrollbar is styled.
 */
import { useEffect } from "react";

const LINGER_MS = 900;

export default function ScrollActivity(): null {
  useEffect(() => {
    const timers = new Map<Element, number>();

    const onScroll = (event: Event) => {
      const target = event.target === document ? document.documentElement : event.target;
      if (!(target instanceof Element)) return;
      if (!target.hasAttribute("data-scrolling")) target.setAttribute("data-scrolling", "");
      window.clearTimeout(timers.get(target));
      timers.set(
        target,
        window.setTimeout(() => {
          target.removeAttribute("data-scrolling");
          timers.delete(target);
        }, LINGER_MS),
      );
    };

    document.addEventListener("scroll", onScroll, { capture: true, passive: true });
    return () => {
      document.removeEventListener("scroll", onScroll, { capture: true });
      timers.forEach((timer, target) => {
        window.clearTimeout(timer);
        target.removeAttribute("data-scrolling");
      });
    };
  }, []);

  return null;
}
