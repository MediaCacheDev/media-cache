/**
 * Adds a note to API reference pages when the release picked in the Version
 * dropdown has no reference of its own (see `archived` in api-packages.mjs), so
 * the page shown documents a later one. Guides pages render as before.
 */
import React, { type ReactNode } from "react";
import DocVersionBanner from "@theme-original/DocVersionBanner";
import type DocVersionBannerType from "@theme/DocVersionBanner";
import type { WrapperProps } from "@docusaurus/types";
import { useLocation } from "@docusaurus/router";
import { apiLocation, hasOwnReference, type ApiLocation } from "@site/src/lib/api-docs";
import { usePackageVersion } from "@site/src/lib/platform-context";

const RELEASES = "https://github.com/MediaCacheDev/media-cache/releases";

type Props = WrapperProps<typeof DocVersionBannerType>;

function ReadFromLatestNote({ location }: { location: ApiLocation }): ReactNode {
  const { pkg } = location;
  const [selected] = usePackageVersion(pkg.id);
  if (location.pinned || hasOwnReference(pkg, selected)) return null;
  return (
    <div className="alert alert--info margin-bottom--md" role="status">
      There's no separate API reference for {pkg.label} {selected}, so this page documents{" "}
      {location.version}. The <a href={RELEASES}>release notes</a> list what changed.
    </div>
  );
}

export default function DocVersionBannerWrapper(props: Props): ReactNode {
  const { pathname } = useLocation();
  const location = apiLocation(pathname);
  return (
    <>
      <DocVersionBanner {...props} />
      {location && <ReadFromLatestNote location={location} />}
    </>
  );
}
