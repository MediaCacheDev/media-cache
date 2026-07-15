/**
 * Platform-synced tab group — a thin wrapper over the theme's `<Tabs>` that
 * pins `groupId="platform"`, the storage slot the navbar Platform dropdown
 * reads/writes. Picking a tab therefore updates the global selection and
 * every other platform-conditional block on the site (and vice versa).
 *
 * MDX usage (registered globally):
 *   <PlatformTabs>
 *     <TabItem value="react" label="React"> … </TabItem>
 *     <TabItem value="vue" label="Vue"> … </TabItem>
 *   </PlatformTabs>
 */
import React, { type ReactNode } from "react";
import Tabs, { type Props as TabsProps } from "@theme/Tabs";

export default function PlatformTabs(props: Omit<TabsProps, "groupId">): ReactNode {
  return <Tabs {...props} groupId="platform" />;
}
