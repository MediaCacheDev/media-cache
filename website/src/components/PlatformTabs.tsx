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
import React, { isValidElement, type ReactNode } from "react";
import clsx from "clsx";
import Tabs, { type Props as TabsProps } from "@theme/Tabs";
import { usePlatform } from "@site/src/lib/platform-context";
import { getPlatform } from "@site/src/platforms";

const tabValue = (c: unknown): string | undefined => {
  if (!isValidElement(c)) return undefined;
  const v = (c.props as { value?: unknown }).value;
  return typeof v === "string" ? v : undefined;
};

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
    <Tabs
      {...rest}
      key={key}
      groupId="platform"
      className={clsx("mc-platform-tabs", rest.className)}
    >
      {visible}
    </Tabs>
  );
}
