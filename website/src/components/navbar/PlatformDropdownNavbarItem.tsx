/**
 * Navbar "Platform" selector — ONE grouped dropdown driving the global
 * platform selection, in two modes:
 *
 *   Click a row (single-select): classic behavior — that platform (or a
 *   whole family / "All Platforms") becomes the selection; any checked
 *   multi-set is cleared.
 *
 *   Check the boxes (multi-select): compose an exact set of platforms.
 *   Content relevant to ANY checked platform stays visible;
 *   `<PlatformTabs>` additionally hides tabs that aren't relevant to the
 *   set. Un-checking everything returns to single-select.
 *
 *   A family row ("Web" / "Hybrid" / "Native") is select-all / deselect-all
 *   over its members, and reads as checked only while all of them are — so
 *   unchecking one platform drops the family with it.
 *
 * Writes the same storage slot as `<Tabs groupId="platform">`, so
 * in-article platform tabs and every `<PlatformSection>` follow instantly.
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
  const { platform, multi, checkedIds, setPlatformId, toggleCheckedId, familyChecked } =
    usePlatform();

  const isActive = (id: string) =>
    multi ? checkedIds.includes(id) : id === platform.id;

  const entries: SelectorEntry[] = [
    // "All Platforms" needs no checkbox — it already means "everything".
    { id: "all", label: "All Platforms", active: !multi && platform.id === "all" },
    ...FAMILIES.flatMap((family) => [
      {
        header: true,
        selectable: true,
        // Both the box and the label toggle the whole family. The label has
        // always read "select all" on hover; now it does that.
        selectAll: true,
        id: family.id,
        label: family.label,
        active: familyChecked(family.id),
        checkbox: true,
        checked: familyChecked(family.id),
      },
      ...PLATFORMS.filter((p) => p.family === family.id).map((p) => ({
        id: p.id,
        label: p.label,
        active: isActive(p.id),
        checkbox: true,
        checked: checkedIds.includes(p.id),
      })),
    ]),
  ];

  return (
    <SelectorDropdown
      label={`Platform: ${platform.label}`}
      entries={entries}
      onSelect={setPlatformId}
      onToggle={toggleCheckedId}
      mobile={mobile}
      className="mc-platform-dropdown"
    />
  );
}
