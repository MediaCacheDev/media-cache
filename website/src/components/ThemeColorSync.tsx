/**
 * Keeps the browser's `theme-color` (the address bar tint on mobile) on the
 * theme the reader picked rather than the one their system prefers.
 *
 * The two `<meta name="theme-color">` tags in docusaurus.config.ts select by
 * `prefers-color-scheme`, which is all a browser can go on before scripts run.
 * The theme toggle can disagree with the system, so once the page is live
 * every tag is given the selected variant's colour - read back from the tags
 * themselves, so the colours are written down in one place only.
 */
import { useEffect } from "react";

type Scheme = "light" | "dark";

export default function ThemeColorSync(): null {
  useEffect(() => {
    const tags = Array.from(document.querySelectorAll<HTMLMetaElement>('meta[name="theme-color"]'));
    const colors: Partial<Record<Scheme, string>> = {};
    for (const tag of tags) {
      const scheme = tag.media.match(/prefers-color-scheme:\s*(light|dark)/)?.[1] as Scheme | undefined;
      if (scheme) colors[scheme] = tag.content;
    }

    const root = document.documentElement;
    const apply = () => {
      const color = colors[root.dataset.theme === "dark" ? "dark" : "light"];
      if (color) tags.forEach((tag) => (tag.content = color));
    };

    apply();
    const observer = new MutationObserver(apply);
    observer.observe(root, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  return null;
}
