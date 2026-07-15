/**
 * Navbar "Platform" selector — ONE grouped dropdown driving the global
 * platform selection. "All Platforms" (everything at once) sits on top; the
 * Web / Hybrid / Native family headers are themselves selectable ("select
 * all" — superset view showing every member platform's content). Writes the
 * same storage slot as `<Tabs groupId="platform">`, so in-article platform
 * tabs and every `<PlatformSection>` follow instantly.
 */
import React, { type ReactNode } from "react";
import { FAMILIES, PLATFORMS } from "@site/src/platforms";
import { usePlatform } from "@site/src/lib/platform-context";
import { SelectorDropdown, type SelectorEntry } from "./SelectorDropdown";

export default function PlatformDropdownNavbarItem({
  mobile,
}: {
  mobile?: boolean;
}): ReactNode {
  const { platform, setPlatformId } = usePlatform();

  const entries: SelectorEntry[] = [
    { id: "all", label: "All Platforms", active: platform.id === "all" },
    ...FAMILIES.flatMap((family) => [
      {
        header: true,
        selectable: true,
        id: family.id,
        label: family.label,
        active: family.id === platform.id,
      },
      ...PLATFORMS.filter((p) => p.family === family.id).map((p) => ({
        id: p.id,
        label: p.label,
        active: p.id === platform.id,
      })),
    ]),
  ];

  return (
    <SelectorDropdown
      label={`Platform: ${platform.label}`}
      entries={entries}
      onSelect={setPlatformId}
      mobile={mobile}
      className="mc-platform-dropdown"
    />
  );
}
