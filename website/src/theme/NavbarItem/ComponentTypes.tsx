/**
 * Registers the custom navbar item types used in docusaurus.config.ts:
 *   { type: "custom-platformDropdown" } — grouped platform selector
 *   { type: "custom-versionDropdown" }  — per-package version selector
 * https://docusaurus.io/docs/swizzling ("custom navbar item types")
 */
import ComponentTypes from "@theme-original/NavbarItem/ComponentTypes";
import PlatformDropdownNavbarItem from "@site/src/components/navbar/PlatformDropdownNavbarItem";
import VersionDropdownNavbarItem from "@site/src/components/navbar/VersionDropdownNavbarItem";

export default {
  ...ComponentTypes,
  "custom-platformDropdown": PlatformDropdownNavbarItem,
  "custom-versionDropdown": VersionDropdownNavbarItem,
};
