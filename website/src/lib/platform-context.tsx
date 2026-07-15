/**
 * Global platform + version selection.
 *
 * The selected platform lives in the SAME storage slot Docusaurus `<Tabs
 * groupId="platform">` uses (`docusaurus.tab.platform`), so the navbar
 * dropdown, in-article platform tabs, and `<PlatformSection>` blocks all stay
 * in sync automatically — picking a tab updates the dropdown and vice versa.
 *
 * Version selections are per publishable package (`mediacache.version.<pkg>`),
 * so switching platform remembers each package's chosen version.
 *
 * A `?platform=<id>` URL param (e.g. from homepage platform cards) overrides
 * the stored selection on navigation.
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
  versionsOf,
  type SelectionDef,
} from "../platforms";

/** Shared with `<Tabs groupId="platform">` — do not rename. */
export const PLATFORM_STORAGE_KEY = "docusaurus.tab.platform";

const versionStorageKey = (pkgId: string) => `mediacache.version.${pkgId}`;

interface PlatformContextValue {
  /** A platform OR a whole-family selection ("All Web" etc.). */
  platform: SelectionDef;
  setPlatformId: (id: string) => void;
}

const PlatformContext = createContext<PlatformContextValue | null>(null);

export function PlatformVersionProvider({ children }: { children: ReactNode }): ReactNode {
  const [storedId, slot] = useStorageSlot(PLATFORM_STORAGE_KEY);
  const platform = getPlatform(storedId) ?? getPlatform(DEFAULT_PLATFORM_ID)!;

  const setPlatformId = useCallback(
    (id: string) => {
      if (getPlatform(id)) slot.set(id);
    },
    [slot],
  );

  // Deep links: ?platform=flutter selects Flutter on every navigation that
  // carries the param (homepage cards, external links, shared URLs).
  const location = useLocation();
  useEffect(() => {
    const param = new URLSearchParams(location.search).get("platform");
    if (param && getPlatform(param) && param !== storedId) {
      slot.set(param);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.search]);

  return (
    <PlatformContext.Provider value={{ platform, setPlatformId }}>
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
