/**
 * Global MDX component registry — every doc page can use these without
 * imports. Keep this list tiny: it's the vocabulary of the conditional
 * content system (plus Tabs/TabItem for convenience).
 */
import MDXComponents from "@theme-original/MDXComponents";
import Tabs from "@theme/Tabs";
import TabItem from "@theme/TabItem";
import PlatformSection from "@site/src/components/PlatformSection";
import PlatformTabs from "@site/src/components/PlatformTabs";
import Version from "@site/src/components/Version";

export default {
  ...MDXComponents,
  PlatformSection,
  PlatformTabs,
  Version,
  Tabs,
  TabItem,
};
