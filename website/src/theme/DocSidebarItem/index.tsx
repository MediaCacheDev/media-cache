/**
 * Whole-page gating: hides a sidebar item when the page's
 * `sidebar_custom_props` gate fails the current platform/version selection.
 *
 * Front matter examples:
 *   sidebar_custom_props: { since: "1.2" }              # appears from v1.2
 *   sidebar_custom_props: { platforms: ["ios"] }        # iOS only
 *   sidebar_custom_props: { platforms: ["cpp"], since: "1.2", pkg: "media-cache" }
 *
 * The page itself still exists at its URL for every build (direct links and
 * search keep working) — only the menu entry is conditional.
 */
import React, { type ReactNode } from "react";
import DocSidebarItem from "@theme-original/DocSidebarItem";
import type DocSidebarItemType from "@theme/DocSidebarItem";
import type { WrapperProps } from "@docusaurus/types";
import { normalizeTargets, useGate } from "@site/src/lib/gates";

type Props = WrapperProps<typeof DocSidebarItemType>;

export default function DocSidebarItemWrapper(props: Props): ReactNode {
  const customProps = (
    props.item as { customProps?: Record<string, unknown> }
  ).customProps;

  const visible = useGate({
    platforms: normalizeTargets(customProps?.platforms as string | string[] | undefined),
    since: customProps?.since as string | undefined,
    until: customProps?.until as string | undefined,
    pkg: customProps?.pkg as string | undefined,
  });

  if (!visible) return null;
  return <DocSidebarItem {...props} />;
}
