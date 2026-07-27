import { useState, useCallback, useRef, useMemo } from "react";
import mediaCacheLogo from "../assets/mediacachelogo.png";

// ─── Icon Registry ────────────────────────────────────────────────────────────

import reactIcon from "../assets/icons/react.svg";
import vueIcon from "../assets/icons/vue.svg";
import angularIcon from "../assets/icons/angular.svg";
import svelteIcon from "../assets/icons/svelte.svg";
import jsIcon from "../assets/icons/javascript.svg";
import reduxIcon from "../assets/icons/redux.svg";
import mobxIcon from "../assets/icons/mobx.svg";
import axiosIcon from "../assets/icons/axios.svg";
import apisauceIcon from "../assets/icons/apisauce.svg";

const icons: Record<string, string> = {
  react: reactIcon,
  vue: vueIcon,
  angular: angularIcon,
  svelte: svelteIcon,
  javascript: jsIcon,
  redux: reduxIcon,
  mobx: mobxIcon,
  axios: axiosIcon,
  apisauce: apisauceIcon,
};

// ─── Types ────────────────────────────────────────────────────────────────────

interface AdapterOption {
  id: string;
  label: string;
  icon: string;
  importPath?: string;
  importName?: string;
  extraPackage?: string;
  configKey?: string;
  configValue?: string;
  isDefault?: boolean;
  interfaceCode?: string;
}

interface AdapterCategory {
  id: string;
  label: string;
  icon: string;
  options: AdapterOption[];
}

// ─── Adapter Data (matches real API) ──────────────────────────────────────────

const categories: AdapterCategory[] = [
  {
    id: "framework",
    label: "Framework",
    icon: "🧩",
    options: [
      { id: "vanilla", label: "Vanilla JS", icon: "javascript", isDefault: true },
      { id: "react", label: "React", icon: "react", importPath: "media-cache/react", importName: "CacheProvider, useCachedMedia" },
      { id: "vue", label: "Vue 3", icon: "vue", importPath: "media-cache/vue", importName: "createCachePlugin, useCachedMedia" },
      { id: "svelte", label: "Svelte", icon: "svelte", importPath: "media-cache/svelte", importName: "createCachedMediaStore" },
      { id: "angular", label: "Angular", icon: "angular", importPath: "media-cache/angular", importName: "MediaCacheService" },
      { id: "preact", label: "Preact", icon: "react", importPath: "media-cache/preact", importName: "useCachedMedia", extraPackage: "preact" },
    ],
  },
  {
    id: "storage",
    label: "Storage",
    icon: "💾",
    options: [
      { id: "indexeddb", label: "IndexedDB", icon: "🗄️", importPath: "media-cache/web", importName: "IndexedDBStorageAdapter", configKey: "storage", configValue: 'new IndexedDBStorageAdapter({ dbName: "my-cache" })', isDefault: true },
      { id: "cache-api", label: "Cache API", icon: "💾", importPath: "media-cache/web", importName: "CacheApiStorageAdapter", configKey: "storage", configValue: "new CacheApiStorageAdapter()" },
      { id: "node-fs", label: "Node FS", icon: "📂", importPath: "media-cache/node", importName: "FileSystemStorageAdapter", configKey: "storage", configValue: 'new FileSystemStorageAdapter({ directory: "/tmp/cache" })' },
      { id: "memory", label: "Memory", icon: "🧠", importPath: "media-cache", importName: "MemoryStorageAdapter", configKey: "storage", configValue: "new MemoryStorageAdapter()" },
      {
        id: "custom-storage", label: "Custom", icon: "🔧", configKey: "storage", configValue: "new MyStorageAdapter()",
        interfaceCode: "// Implement StorageAdapter:\nclass MyStorageAdapter implements StorageAdapter {\n  async read(key: string): Promise<ArrayBuffer | null> { /* ... */ }\n  async write(key: string, data: ArrayBuffer): Promise<void> { /* ... */ }\n  async delete(key: string): Promise<void> { /* ... */ }\n  async exists(key: string): Promise<boolean> { /* ... */ }\n  async getSize(key: string): Promise<number | null> { /* ... */ }\n  async listKeys(): Promise<string[]> { /* ... */ }\n  async getTotalSize(): Promise<number> { /* ... */ }\n}",
      },
    ],
  },
  {
    id: "network",
    label: "Network",
    icon: "🌐",
    options: [
      { id: "fetch", label: "Fetch", icon: "🌐", isDefault: true },
      { id: "axios", label: "Axios", icon: "axios", extraPackage: "axios", configKey: "request", configValue: "axiosFetcher" },
      { id: "apisauce", label: "Apisauce", icon: "apisauce", extraPackage: "apisauce", configKey: "request", configValue: "apisauceFetcher" },
      { id: "ky", label: "Ky", icon: "🦊", extraPackage: "ky", configKey: "request", configValue: "kyFetcher" },
      { id: "custom-network", label: "Custom", icon: "🔧", configKey: "request", configValue: "myCustomFetcher" },
    ],
  },
  {
    id: "state",
    label: "State",
    icon: "🔄",
    options: [
      { id: "none", label: "None", icon: "📦", isDefault: true },
      { id: "redux", label: "Redux", icon: "redux", importPath: "media-cache", importName: "createReduxBinding, mediaCacheReducer", extraPackage: "redux" },
      { id: "zustand", label: "Zustand", icon: "🐻", importPath: "media-cache", importName: "createZustandSlice", extraPackage: "zustand" },
      { id: "mobx", label: "MobX", icon: "mobx", importPath: "media-cache", importName: "createMobxBinding", extraPackage: "mobx" },
      { id: "cache-store", label: "CacheStore", icon: "📊", importPath: "media-cache", importName: "createCacheStore" },
    ],
  },
  {
    id: "video",
    label: "Video",
    icon: "🎬",
    options: [
      { id: "none", label: "None", icon: "➖", isDefault: true },
      { id: "streaming", label: "Streaming", icon: "📡" },
      { id: "hls", label: "HLS", icon: "📺", importPath: "media-cache/hls", importName: "hlsPlugin" },
      { id: "dash", label: "DASH", icon: "📺", importPath: "media-cache/dash", importName: "dashPlugin" },
    ],
  },
  {
    id: "logger",
    label: "Logger",
    icon: "📋",
    options: [
      { id: "console", label: "Console", icon: "🖥️", isDefault: true },
      { id: "debug", label: "Debug level", icon: "🐛", configKey: "logLevel", configValue: '"debug"' },
      { id: "custom-logger", label: "Custom", icon: "🔧", configKey: "logger", configValue: "myLogger" },
    ],
  },
];

function getDefaultSelections(): Record<string, number> {
  const sel: Record<string, number> = {};
  for (const cat of categories) {
    const idx = cat.options.findIndex((o) => o.isDefault);
    sel[cat.id] = idx >= 0 ? idx : 0;
  }
  return sel;
}

// ─── Code Generator ───────────────────────────────────────────────────────────

function generateInstallCommand(selections: Record<string, number>): string {
  const packages = new Set<string>(["media-cache"]);
  for (const cat of categories) {
    const option = cat.options[selections[cat.id]];
    if (option?.extraPackage) packages.add(option.extraPackage);
  }
  return `npm install ${[...packages].join(" ")}`;
}

function generateInitCode(
  selections: Record<string, number>,
  strategy: string,
): string {
  const imports: string[] = [];
  const configEntries: string[] = [];
  const extras: string[] = [];
  const interfaces: string[] = [];

  imports.push('import { createMediaCache } from "media-cache";');

  for (const cat of categories) {
    const option = cat.options[selections[cat.id]];
    if (!option) continue;
    if (option.importPath && option.importName) {
      imports.push(`import { ${option.importName} } from "${option.importPath}";`);
    }
    if (option.configKey && option.configValue) {
      configEntries.push(`  ${option.configKey}: ${option.configValue},`);
    }
    if (option.interfaceCode) interfaces.push(option.interfaceCode);
  }

  const fw = categories.find((c) => c.id === "framework");
  if (fw) {
    const opt = fw.options[selections["framework"]];
    if (opt?.id === "react") {
      extras.push("", "// Wrap your app:", "// <CacheProvider cache={cache}>", "//   <App />", "// </CacheProvider>");
    }
    if (opt?.id === "vue") {
      extras.push("", "// In your Vue app:", "// app.use(createCachePlugin(cache));");
    }
  }

  const st = categories.find((c) => c.id === "state");
  if (st) {
    const opt = st.options[selections["state"]];
    if (opt?.id === "redux") {
      extras.push("", "// Add to your Redux store:", "// { mediaCache: mediaCacheReducer }");
    }
    if (opt?.id === "cache-store") {
      extras.push("", "// Subscribe to cache state:", "// const store = createCacheStore(cache);", "// store.subscribe(() => console.log(store.getSnapshot()));");
    }
  }

  const vid = categories.find((c) => c.id === "video");
  if (vid) {
    const opt = vid.options[selections["video"]];
    if (opt?.id === "streaming") {
      extras.push(
        "",
        "// Stream-while-cache (auto-selects MSE feed or SW serve-and-fill):",
        "// const stream = cache.stream(videoUrl, { prefetchSeconds: 3 });",
        "// await stream.ready;",
        "// videoElement.src = stream.src;",
      );
    }
  }

  const lines = [...imports, "", "const cache = createMediaCache({", `  defaultStrategy: "${strategy}",`, ...configEntries, "});", ...extras];

  if (interfaces.length > 0) {
    lines.push("", "// ─── Custom Adapter Interfaces ─────────────────────────");
    for (const iface of interfaces) {
      lines.push("", iface);
    }
  }

  return lines.join("\n");
}

function generateUsageExample(selections: Record<string, number>): string {
  const fw = categories.find((c) => c.id === "framework");
  const opt = fw?.options[selections["framework"]];

  switch (opt?.id) {
    case "react":
      return `import { useCachedMedia } from "media-cache/react";

function HeroImage() {
  const { src, loading, error } = useCachedMedia(
    "https://cdn.example.com/hero.jpg"
  );
  if (loading) return <div>Loading...</div>;
  if (error) return <div>Error: {error.message}</div>;
  return <img src={src ?? undefined} alt="Hero" />;
}`;

    case "vue":
      return `<script setup>
import { useCachedMedia } from "media-cache/vue";
import * as vue from "vue";

const { src, loading } = useCachedMedia(
  cache,
  "https://cdn.example.com/hero.jpg",
  undefined,
  vue
);
</script>

<template>
  <div v-if="loading">Loading...</div>
  <img v-else :src="src" alt="Hero" />
</template>`;

    case "svelte":
      return `<script>
import { createCachedMediaStore } from "media-cache/svelte";

const media = createCachedMediaStore(cache,
  "https://cdn.example.com/hero.jpg"
);
</script>

{#if $media.loading}
  <div>Loading...</div>
{:else if $media.src}
  <img src={$media.src} alt="Hero" />
{/if}`;

    case "preact":
      return `import { useCachedMedia } from "media-cache/preact";
import * as hooks from "preact/hooks";

function HeroImage() {
  const { src, loading } = useCachedMedia(
    cache,
    "https://cdn.example.com/hero.jpg",
    undefined,
    hooks
  );
  if (loading) return <div>Loading...</div>;
  return <img src={src ?? undefined} alt="Hero" />;
}`;

    default:
      return `const handle = cache.get("https://cdn.example.com/hero.jpg");
const result = await handle;

// Without a Service Worker, src is a blob: URL that pins
// the bytes in memory; with a SW it's the original URL.
document.getElementById("hero").src = handle.src;
console.log(result.fromCache ? "From cache" : "Downloaded");

// When the element no longer needs the src, release it —
// revokes the blob: URL (safe no-op in SW mode).
// Framework hooks do this automatically on unmount.
handle.release();`;
  }
}

// ─── Star Wheel Component ─────────────────────────────────────────────────────

const STAR_RADIUS = 72;

function AdapterIcon({ icon, size = 20 }: { icon: string; size?: number }) {
  const resolved = icons[icon];
  if (resolved) {
    return <img src={resolved} alt="" width={size} height={size} style={{ objectFit: "contain", pointerEvents: "none" }} />;
  }
  return <span style={{ fontSize: size * 0.85, userSelect: "none", lineHeight: 1 }}>{icon}</span>;
}

function StarWheel({
  category,
  selectedIndex,
  onSelect,
  inwardAngle,
}: {
  category: AdapterCategory;
  selectedIndex: number;
  onSelect: (catId: string, idx: number) => void;
  inwardAngle: number;
}) {
  const options = category.options;
  const count = options.length;
  const prevRotation = useRef(0);

  const armAngle = (i: number) => (360 / count) * i;
  const target = inwardAngle - armAngle(selectedIndex);
  const norm = (d: number) => ((d % 360) + 360) % 360;
  const diff = norm(target - prevRotation.current + 180) - 180;
  const smooth = prevRotation.current + diff;
  prevRotation.current = smooth;

  return (
    <div className="star-wheel">
      <div
        className="star-ring"
        style={{
          width: STAR_RADIUS * 2 + 68,
          height: STAR_RADIUS * 2 + 68,
          transform: `rotate(${smooth}deg)`,
        }}
      >
        <button
          className="star-hub"
          style={{ transform: `translate(-50%, -50%) rotate(${-smooth}deg)` }}
          onClick={() => onSelect(category.id, (selectedIndex + 1) % count)}
        >
          <span style={{ fontSize: "1.1rem", lineHeight: 1 }}>{category.icon}</span>
          <span className="star-hub-label">{category.label}</span>
        </button>

        {options.map((option, i) => {
          const a = armAngle(i);
          const rad = (a * Math.PI) / 180;
          const x = Math.cos(rad) * STAR_RADIUS;
          const y = Math.sin(rad) * STAR_RADIUS;
          return (
            <button
              key={option.id}
              className={`star-arm${i === selectedIndex ? " selected" : ""}`}
              style={{ transform: `translate(calc(-50% + ${x}px), calc(-50% + ${y}px)) rotate(${-smooth}deg)` }}
              onClick={() => onSelect(category.id, i)}
              title={option.label}
            >
              <AdapterIcon icon={option.icon} size={22} />
              <span className="star-arm-label">{option.label}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

// ─── Wheel positions ──────────────────────────────────────────────────────────

const WHEEL_POSITIONS: { catId: string; angle: number; x: number; y: number }[] = [
  { catId: "framework", angle: 270, x: 0, y: -260 },
  { catId: "storage", angle: 210, x: -245, y: -125 },
  { catId: "network", angle: 330, x: 245, y: -125 },
  { catId: "state", angle: 150, x: -245, y: 125 },
  { catId: "logger", angle: 30, x: 245, y: 125 },
  { catId: "video", angle: 90, x: 0, y: 260 },
];

// ─── Code Block ───────────────────────────────────────────────────────────────

function CodeBlock({ code, label }: { code: string; label?: string }) {
  const [copied, setCopied] = useState(false);
  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }, [code]);
  return (
    <div className="install-code-block">
      {label && <div className="install-code-label">{label}</div>}
      <pre><code>{code}</code></pre>
      <button className="install-copy-btn" onClick={handleCopy}>{copied ? "Copied!" : "Copy"}</button>
    </div>
  );
}

// ─── Strategy Selector ────────────────────────────────────────────────────────

const STRATEGIES = ["cache-first", "network-first", "stale-while-revalidate", "cache-only", "network-only"];

function StrategySelector({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  return (
    <div className="install-strategy">
      <label>Default Strategy:</label>
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        {STRATEGIES.map((s) => <option key={s} value={s}>{s}</option>)}
      </select>
    </div>
  );
}

// ─── Page ─────────────────────────────────────────────────────────────────────

export function InstallationPage() {
  const [selections, setSelections] = useState(getDefaultSelections);
  const [strategy, setStrategy] = useState("cache-first");

  const handleSelect = useCallback((catId: string, idx: number) => {
    setSelections((prev) => ({ ...prev, [catId]: idx }));
  }, []);

  const installCmd = useMemo(() => generateInstallCommand(selections), [selections]);
  const initCode = useMemo(() => generateInitCode(selections, strategy), [selections, strategy]);
  const usageCode = useMemo(() => generateUsageExample(selections), [selections]);

  return (
    <div className="page-header">
      <h1>Installation & Setup</h1>
      <p className="page-subtitle">Choose your stack — get copy-pasteable code.</p>

      <div className="install-arena">
        {/* Center logo */}
        <div className="install-center-logo">
          <img src={mediaCacheLogo} alt="MediaCache" className="install-center-img" />
        </div>

        {/* Connector lines */}
        <svg className="install-connectors" viewBox="-400 -400 800 800">
          {WHEEL_POSITIONS.map(({ catId, x, y }) => (
            <line key={catId} x1={0} y1={0} x2={x} y2={y} stroke="var(--border)" strokeWidth={1.5} strokeDasharray="6 4" opacity={0.6} />
          ))}
        </svg>

        {/* Star wheels */}
        {WHEEL_POSITIONS.map(({ catId, angle, x, y }) => {
          const cat = categories.find((c) => c.id === catId);
          if (!cat) return null;
          return (
            <div
              key={catId}
              className="install-wheel-slot"
              style={{ transform: `translate(${x}px, ${y}px)` }}
            >
              <StarWheel
                category={cat}
                selectedIndex={selections[catId] ?? 0}
                onSelect={handleSelect}
                inwardAngle={(angle + 180) % 360}
              />
            </div>
          );
        })}
      </div>

      {/* Selected summary */}
      <div className="card install-summary">
        <h3>Your Configuration</h3>
        <div className="install-chips">
          {categories.map((cat) => {
            const opt = cat.options[selections[cat.id]];
            return (
              <span key={cat.id} className="install-chip">
                <span className="install-chip-cat">{cat.label}:</span>{" "}
                <strong>{opt?.label ?? "—"}</strong>
              </span>
            );
          })}
        </div>
      </div>

      <StrategySelector value={strategy} onChange={setStrategy} />

      <div className="install-code-grid">
        <CodeBlock code={installCmd} label="Install" />
        <CodeBlock code={initCode} label="Initialize" />
        <CodeBlock code={usageCode} label="Usage" />
      </div>
    </div>
  );
}
