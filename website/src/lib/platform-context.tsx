/**
 * Global platform + version selection.
 *
 * TWO selection modes, one context:
 *
 *   Single-select (classic): the selected platform lives in the SAME storage
 *   slot Docusaurus `<Tabs groupId="platform">` uses
 *   (`docusaurus.tab.platform`), so the navbar dropdown, in-article platform
 *   tabs, and `<PlatformSection>` blocks stay in sync automatically.
 *
 *   Multi-select (navbar checkboxes): any mix of platform / family ids in a
 *   second slot (`mediacache.platforms`, comma-separated). The effective
 *   selection is the UNION of the checked platforms; `<PlatformTabs>` then
 *   hides tabs irrelevant to the checked set. Un-checking everything drops
 *   back to single-select mode. The primary slot keeps tracking the first
 *   checked platform so tab auto-selection still works.
 *
 * Version selections are per publishable package (`mediacache.version.<pkg>`),
 * so switching platform remembers each package's chosen version.
 *
 * A `?platform=<id>` URL param (e.g. from homepage platform cards) overrides
 * the stored selection on navigation; `?platform=ios,android` selects a
 * multi-set.
 */
import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { createStorageSlot, useStorageSlot } from "@docusaurus/theme-common";
import { useLocation } from "@docusaurus/router";
import {
  DEFAULT_PLATFORM_ID,
  getPlatform,
  multiSelection,
  versionsOf,
  type SelectionDef,
} from "../platforms";

/** Shared with `<Tabs groupId="platform">` — do not rename. */
export const PLATFORM_STORAGE_KEY = "docusaurus.tab.platform";
/** Comma-separated checked ids; empty/absent = single-select mode. */
export const MULTI_STORAGE_KEY = "mediacache.platforms";

const versionStorageKey = (pkgId: string) => `mediacache.version.${pkgId}`;

interface PlatformContextValue {
  /**
   * The effective selection: a platform, a family superset ("All Web"), or —
   * in multi-select mode — the union of the checked platforms.
   */
  platform: SelectionDef;
  /** True when the navbar checkboxes are driving the selection. */
  multi: boolean;
  /** Raw checked ids (platform and/or family ids); empty in single mode. */
  checkedIds: string[];
  /** Single-select: clears any multi-set and selects one id. */
  setPlatformId: (id: string) => void;
  /** Checkbox toggle: enters/updates multi-select mode. */
  toggleCheckedId: (id: string) => void;
}

const PlatformContext = createContext<PlatformContextValue | null>(null);

const parseIds = (raw: string | null): string[] =>
  (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter((id) => !!getPlatform(id));

export function PlatformVersionProvider({ children }: { children: ReactNode }): ReactNode {
  const [storedId, slot] = useStorageSlot(PLATFORM_STORAGE_KEY);
  const [storedMulti, multiSlot] = useStorageSlot(MULTI_STORAGE_KEY);

  const checkedIds = useMemo(() => parseIds(storedMulti), [storedMulti]);
  const multi = checkedIds.length > 0;
  const single = getPlatform(storedId) ?? getPlatform(DEFAULT_PLATFORM_ID)!;
  const platform = multi ? (multiSelection(checkedIds) ?? single) : single;

  const setPlatformId = useCallback(
    (id: string) => {
      if (!getPlatform(id)) return;
      multiSlot.set("");
      slot.set(id);
    },
    [slot, multiSlot],
  );

  const toggleCheckedId = useCallback(
    (id: string) => {
      if (!getPlatform(id)) return;
      const current = parseIds(multiSlot.get());
      const next = current.includes(id)
        ? current.filter((c) => c !== id)
        : [...current, id];
      multiSlot.set(next.join(","));
      // keep the primary slot on a checked platform so <Tabs> auto-selects
      // something relevant (first checked, resolving families to members)
      if (next.length > 0) {
        const first = getPlatform(next[0])!;
        slot.set(first.members?.[0] ?? first.id);
      }
    },
    [slot, multiSlot],
  );

  // Deep links: ?platform=flutter selects Flutter on every navigation that
  // carries the param (homepage cards, external links, shared URLs);
  // ?platform=ios,android checks a multi-set.
  const location = useLocation();
  useEffect(() => {
    const param = new URLSearchParams(location.search).get("platform");
    if (!param) return;
    const ids = parseIds(param);
    if (ids.length > 1) {
      if (param !== storedMulti) {
        multiSlot.set(ids.join(","));
        const first = getPlatform(ids[0])!;
        slot.set(first.members?.[0] ?? first.id);
      }
    } else if (ids.length === 1 && (ids[0] !== storedId || multi)) {
      multiSlot.set("");
      slot.set(ids[0]);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search]);

  return (
    <PlatformContext.Provider
      value={{ platform, multi, checkedIds, setPlatformId, toggleCheckedId }}
    >
      {children}
    </PlatformContext.Provider>
  );
}

export function usePlatform(): PlatformContextValue {
  const ctx = useContext(PlatformContext);
  if (!ctx) throw new Error("usePlatform must be used inside PlatformVersionProvider");
  return ctx;
}

/**
 * Selected version of a package (default: latest). Returns the version plus a
 * setter; reads/writes a per-package storage slot so components across the
 * page (navbar dropdown, `<Version>` blocks, sidebar gates) stay in sync.
 *
 * NOT built on Docusaurus's `useStorageSlot`: that hook caches the slot for
 * the key it saw on FIRST render ("assumes storage slot config is constant"),
 * but our key changes whenever the platform switches (gates re-target the new
 * platform's primary package), which left components listening on a stale
 * slot. We recreate the slot per key instead.
 */
export function usePackageVersion(pkgId: string): [string, (v: string) => void] {
  const slot = useMemo(() => createStorageSlot(versionStorageKey(pkgId)), [pkgId]);
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined") return () => {};
      return slot.listen(onChange);
    },
    [slot],
  );
  const stored = useSyncExternalStore(subscribe, () => slot.get(), () => null);
  const versions = versionsOf(pkgId);
  const version = stored && versions.includes(stored) ? stored : (versions[0] ?? "0.0.0");
  const setVersion = useCallback(
    (v: string) => {
      if (versions.includes(v)) slot.set(v);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [slot, versions.join(",")],
  );
  return [version, setVersion];
}

/**
 * Selected versions of ALL the top-level packages of a selection, as a
 * `pkgId -> version` map (default: latest). One hook call regardless of how
 * many top packages the selection has (family selections union several), so
 * gate evaluation stays hook-order-safe across selection changes.
 */
export function useSelectedVersionMap(selection: SelectionDef): Record<string, string> {
  const topsKey = selection.packages.join(",");
  const slots = useMemo(
    () =>
      selection.packages.map((pkgId) => ({
        pkgId,
        slot: createStorageSlot(versionStorageKey(pkgId)),
      })),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [topsKey],
  );
  const subscribe = useCallback(
    (onChange: () => void) => {
      if (typeof window === "undefined") return () => {};
      const unsubs = slots.map(({ slot }) => slot.listen(onChange));
      return () => unsubs.forEach((u) => u());
    },
    [slots],
  );
  // String snapshot => stable value equality for useSyncExternalStore.
  const snapshot = useSyncExternalStore(
    subscribe,
    () => slots.map(({ slot }) => slot.get() ?? "").join("\u0000"),
    () => "",
  );
  return useMemo(() => {
    const storedValues = snapshot.split("\u0000");
    const map: Record<string, string> = {};
    slots.forEach(({ pkgId }, i) => {
      const versions = versionsOf(pkgId);
      const stored = storedValues[i];
      map[pkgId] =
        stored && versions.includes(stored) ? stored : (versions[0] ?? "0.0.0");
    });
    return map;
  }, [slots, snapshot]);
}
