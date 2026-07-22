/**
 * Platform-synced tab group — a wrapper over the theme's `<Tabs>` that pins
 * `groupId="platform"`, the storage slot the navbar Platform dropdown
 * reads/writes. Picking a tab therefore updates the global selection and
 * every other platform-conditional block on the site (and vice versa).
 *
 * In MULTI-SELECT mode (navbar checkboxes) the tab strip is filtered down to
 * the tabs relevant to the checked set — checking iOS + Android hides the
 * web-framework tabs entirely. A tab is relevant when:
 *   - its value is one of the checked platforms (families expand to their
 *     members), or
 *   - it's the generic JS-core tab (`vanilla`, usually labelled "Web / JS")
 *     and some checked JS-core platform has no dedicated tab in this strip
 *     (a React user reads the "Web / JS" snippet on pages without a React
 *     tab; a React Native user doesn't when an RN tab exists).
 * If nothing matches, all tabs render (never show an empty strip).
 *
 * MDX usage (registered globally):
 *   <PlatformTabs>
 *     <TabItem value="react" label="React"> … </TabItem>
 *     <TabItem value="vue" label="Vue"> … </TabItem>
 *   </PlatformTabs>
 */
import React, {
  isValidElement,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import clsx from "clsx";
import Tabs, { type Props as TabsProps } from "@theme/Tabs";
import { usePlatform } from "@site/src/lib/platform-context";
import { getPlatform } from "@site/src/platforms";

/** `useLayoutEffect` measures the DOM before paint (no arrow "flash"), but it
 *  warns under SSR where there's no DOM — fall back to `useEffect` on the
 *  server (Docusaurus static render). */
const useIsoLayoutEffect =
  typeof window !== "undefined" ? useLayoutEffect : useEffect;

const tabValue = (c: unknown): string | undefined => {
  if (!isValidElement(c)) return undefined;
  const v = (c.props as { value?: unknown }).value;
  return typeof v === "string" ? v : undefined;
};

/** Distance the arrow buttons scroll per click, and the padding kept clear of
 *  them when auto-revealing a tab. */
const EDGE_PAD = 28;

/**
 * Wraps the theme `<Tabs>` in a horizontally-scrollable strip with auto
 * show/hide chevron arrows and edge fades, so an overflowing platform tab row
 * signals (and reveals) the hidden tabs instead of silently clipping.
 *
 * The native scrollbar is hidden (it would collide with the active-tab
 * underline); the arrows + fades are the affordance. The active tab is scrolled
 * into view on any selection — click, keyboard, or the navbar Platform dropdown
 * — via a MutationObserver on the `--active` class, so external changes track
 * too. `signature` changes whenever the visible set or selection changes and
 * forces the observers to re-bind against the freshly-rendered tablist.
 */
function ScrollableTabStrip({
  signature,
  children,
}: {
  signature: string;
  children: ReactNode;
}): ReactNode {
  const wrapRef = useRef<HTMLDivElement>(null);
  const [canLeft, setCanLeft] = useState(false);
  const [canRight, setCanRight] = useState(false);

  // Always resolve the tablist LIVE from the wrapper. `<Tabs>` can re-mount its
  // DOM (storage-slot selection changes, hydration, HMR) without our
  // `signature` changing — a cached node would then be detached and measure
  // 0×0, silently hiding the arrows until the next re-bind.
  const getList = useCallback(
    () => wrapRef.current?.querySelector<HTMLUListElement>('[role="tablist"]') ?? null,
    [],
  );

  const refresh = useCallback(() => {
    const el = getList();
    const wrap = wrapRef.current;
    if (!el || !wrap) return;
    const { scrollLeft, scrollWidth, clientWidth } = el;
    setCanLeft(scrollLeft > 1);
    setCanRight(scrollLeft + clientWidth < scrollWidth - 1);
    wrap.style.setProperty("--mc-tabstrip-h", `${el.offsetHeight}px`);
  }, [getList]);

  const revealActive = useCallback(
    (behavior: ScrollBehavior) => {
      const el = getList();
      if (!el) return;
      const active = el.querySelector<HTMLElement>(".tabs__item--active");
      if (!active) return;
      const lr = el.getBoundingClientRect();
      const ar = active.getBoundingClientRect();
      let delta = 0;
      if (ar.left < lr.left + EDGE_PAD) delta = ar.left - (lr.left + EDGE_PAD);
      else if (ar.right > lr.right - EDGE_PAD) delta = ar.right - (lr.right - EDGE_PAD);
      if (delta) el.scrollBy({ left: delta, behavior });
    },
    [getList],
  );

  useIsoLayoutEffect(() => {
    const wrap = wrapRef.current;
    if (!wrap) return;

    // Everything binds to the WRAPPER (our own div, never replaced by React)
    // rather than the tablist node: `<Tabs>` can swap its DOM out from under us
    // (hydration, storage-sync re-render) and listeners bound to the old node
    // would go silently dead — arrows stuck hidden until the next re-bind.

    // Measure synchronously (before paint) so the arrows + strip height are
    // correct on the very first frame — no top-flash, no "hidden until you
    // click a tab".
    refresh();
    let raf = 0;
    const schedule = () => {
      cancelAnimationFrame(raf);
      raf = requestAnimationFrame(refresh);
    };

    // Reveal the active tab once layout is final (a page landed on with the
    // last platform selected should start scrolled to it, not at zero).
    const rafReveal = requestAnimationFrame(() => {
      refresh();
      revealActive("auto");
    });

    // Scroll doesn't bubble, but it DOES propagate in the capture phase — so a
    // capture listener on the wrapper hears the tablist scrolling whichever
    // node it currently is.
    const onScroll = () => refresh();
    wrap.addEventListener("scroll", onScroll, { capture: true, passive: true });

    const ro = new ResizeObserver(schedule);
    ro.observe(wrap);
    const list = getList();
    if (list) ro.observe(list);

    // Selection can change from a tab click, keyboard nav, or the navbar
    // dropdown — all surface as the `--active` class moving on a tab item.
    // Watching the wrapper subtree also survives the tablist being replaced
    // (childList). Only a selection change scrolls the active tab into view —
    // our own --left/--right class toggles must NOT, or they'd yank the strip
    // back while the user is scrolling it.
    const mo = new MutationObserver((muts) => {
      let selectionChanged = false;
      for (const m of muts) {
        if (
          m.type === "attributes" &&
          m.target instanceof HTMLElement &&
          m.target.classList.contains("tabs__item")
        ) {
          selectionChanged = true;
          break;
        }
      }
      schedule();
      if (selectionChanged) revealActive("smooth");
    });
    mo.observe(wrap, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ["class"],
    });

    window.addEventListener("resize", schedule);

    // Web fonts change tab widths after first paint (and hydration/sidebar can
    // reflow the content column); re-measure when fonts are ready plus a couple
    // of safety ticks so overflow is detected even if the first frame was early.
    const fonts = (document as unknown as { fonts?: { ready?: Promise<unknown> } }).fonts;
    fonts?.ready?.then(schedule).catch(() => {});
    const t1 = setTimeout(schedule, 250);
    const t2 = setTimeout(schedule, 800);

    return () => {
      cancelAnimationFrame(raf);
      cancelAnimationFrame(rafReveal);
      clearTimeout(t1);
      clearTimeout(t2);
      wrap.removeEventListener("scroll", onScroll, { capture: true });
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", schedule);
    };
  }, [signature, getList, refresh, revealActive]);

  const nudge = (dir: number) => {
    const el = getList();
    if (!el) return;
    el.scrollBy({ left: dir * Math.max(140, el.clientWidth * 0.7), behavior: "smooth" });
  };

  return (
    <div
      ref={wrapRef}
      className={clsx("mc-tabscroll", canLeft && "mc-tabscroll--left", canRight && "mc-tabscroll--right")}
    >
      <button
        type="button"
        aria-hidden="true"
        tabIndex={-1}
        className="mc-tabscroll__arrow mc-tabscroll__arrow--left"
        onClick={() => nudge(-1)}
      >
        ‹
      </button>
      {children}
      <button
        type="button"
        aria-hidden="true"
        tabIndex={-1}
        className="mc-tabscroll__arrow mc-tabscroll__arrow--right"
        onClick={() => nudge(1)}
      >
        ›
      </button>
    </div>
  );
}

export default function PlatformTabs(props: Omit<TabsProps, "groupId">): ReactNode {
  const { platform, multi } = usePlatform();
  const { children, ...rest } = props;

  let visible = React.Children.toArray(children);
  if (multi) {
    const members = platform.members ?? [platform.id];
    const values = new Set(visible.map(tabValue).filter((v): v is string => !!v));
    // "Web / JS" (value: vanilla) covers checked JS-core platforms that have
    // no dedicated tab in this particular strip.
    const jsOrphans = members.filter(
      (id) => !values.has(id) && getPlatform(id)?.cores.includes("js"),
    );
    const relevant = (value: string | undefined) =>
      value !== undefined &&
      (members.includes(value) || (value === "vanilla" && jsOrphans.length > 0));
    const kept = visible.filter((c) => relevant(tabValue(c)));
    if (kept.length > 0) visible = kept;
  }

  // Remount when the visible set changes so <Tabs> re-derives its selected
  // tab (its internal state can point at a tab that was just filtered out).
  const key = visible
    .map((c) => (isValidElement(c) ? String((c.props as { value?: unknown }).value) : "?"))
    .join("|");

  // Marker class distinguishes platform strips from other tab groups on the
  // page (e.g. npm2yarn package-manager tabs) for styling and tests.
  return (
    <ScrollableTabStrip signature={`${key}::${platform.id}`}>
      <Tabs
        {...rest}
        key={key}
        groupId="platform"
        className={clsx("mc-platform-tabs", rest.className)}
      >
        {visible}
      </Tabs>
    </ScrollableTabStrip>
  );
}
