/**
 * The playground's tabs and the URLs they live at.
 *
 * Imported by docusaurus.config.ts to register one route per tab, so this file
 * must stay free of runtime imports - the config loads it outside the bundler.
 */

export const STAGE_IDS = ["video", "images", "data", "eviction"] as const;

export type StageId = (typeof STAGE_IDS)[number];

export const DEFAULT_STAGE: StageId = "video";

export const PLAYGROUND_PATH = "/playground";

export const STAGES: {
  id: StageId;
  label: string;
  title: string;
  description: string;
}[] = [
  {
    id: "video",
    label: "Video",
    title: "Playground: Video",
    description:
      "Stream a video through a live media-cache instance and a simulated origin in your browser - watch which range requests happen and which don't.",
  },
  {
    id: "images",
    label: "Images",
    title: "Playground: Images",
    description:
      "Load an image gallery through a live media-cache instance and a simulated origin in your browser - the second pass never reaches the origin.",
  },
  {
    id: "data",
    label: "Data (JSON)",
    title: "Playground: Data",
    description:
      "Fetch JSON through a live media-cache instance and a simulated origin in your browser - strategies, TTLs and remembered failures, request by request.",
  },
  {
    id: "eviction",
    label: "Eviction",
    title: "Playground: Eviction",
    description:
      "Compare the Decay, LRU and LFU eviction strategies on a simulated cache - tune the budget, advance the clock and watch the ranking change.",
  },
];

export function stagePath(id: StageId): string {
  return `${PLAYGROUND_PATH}/${id}/`;
}

/**
 * The tab a pathname points at: the default for the bare playground URL,
 * `null` for anything under it that is not a tab.
 */
export function stageFromPath(pathname: string): StageId | null {
  const rest = pathname
    .slice(PLAYGROUND_PATH.length)
    .replace(/^\/+|\/+$/g, "");
  if (rest === "") return DEFAULT_STAGE;
  return (STAGE_IDS as readonly string[]).includes(rest) ? (rest as StageId) : null;
}
