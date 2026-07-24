import { useState, useCallback } from "react";
import { BrowserRouter, Routes, Route, NavLink } from "react-router-dom";
import { useDarkMode } from "./hooks/use-dark-mode.ts";
import { StateDrawer } from "./components/StateDrawer.tsx";
import { CacheStrategiesPage } from "./pages/CacheStrategies.tsx";
import { StorageExplorerPage } from "./pages/StorageExplorer.tsx";
import { DownloadManagerPage } from "./pages/DownloadManager.tsx";
import { EventSystemPage } from "./pages/EventSystem.tsx";
import { EvictionPage } from "./pages/Eviction.tsx";
import { OverviewPage } from "./pages/Overview.tsx";
import { StreamingDemoPage } from "./pages/StreamingDemo.tsx";
import { VideoPlayerPage } from "./pages/VideoPlayer.tsx";
import { VideoStreamSWPage } from "./pages/VideoStreamSW.tsx";
import { InstallationPage } from "./pages/Installation.tsx";
import { ImageGalleryPage } from "./pages/ImageGallery.tsx";
import { SignedUrlsPage } from "./pages/SignedUrls.tsx";
import { ConfiguratorPage } from "./pages/Configurator.tsx";
import "./styles.css";

const NAV_ITEMS = [
  { path: "/", label: "Overview" },
  { path: "/configurator", label: "Stack Configurator" },
  { path: "/installation", label: "Installation" },
  { path: "/strategies", label: "Cache Strategies" },
  { path: "/storage", label: "Storage Explorer" },
  { path: "/downloads", label: "Download Manager" },
  { path: "/eviction", label: "Eviction Playground" },
  { path: "/events", label: "Event System" },
  { path: "/gallery", label: "Image Gallery" },
  { path: "/signed-urls", label: "Signed URLs" },
  { path: "/video", label: "Video — MSE (no SW)" },
  { path: "/video-sw", label: "Video — SW (pull)" },
  { path: "/streaming", label: "Streaming" },
];

export function App() {
  const [dark, toggleDark] = useDarkMode();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const toggleDrawer = useCallback(() => setDrawerOpen((o) => !o), []);

  return (
    <BrowserRouter>
      <div className="app-layout">
        <aside className="sidebar">
          <div className="sidebar-logo">MediaCache</div>
          <div className="sidebar-subtitle">Interactive Demo</div>
          <nav>
            <ul className="sidebar-nav">
              {NAV_ITEMS.map(({ path, label }) => (
                <li key={path}>
                  <NavLink
                    to={path}
                    end={path === "/"}
                    className={({ isActive }) => (isActive ? "active" : "")}
                  >
                    {label}
                  </NavLink>
                </li>
              ))}
            </ul>
          </nav>
          <div className="sidebar-footer">
            <button className="theme-toggle" onClick={toggleDark}>
              {dark ? "Light Mode" : "Dark Mode"}
            </button>
          </div>
        </aside>

        <main className={`main-content${drawerOpen ? " drawer-open" : ""}`}>
          <Routes>
            <Route path="/" element={<OverviewPage />} />
            <Route path="/configurator" element={<ConfiguratorPage />} />
            <Route path="/installation" element={<InstallationPage />} />
            <Route path="/strategies" element={<CacheStrategiesPage />} />
            <Route path="/storage" element={<StorageExplorerPage />} />
            <Route path="/downloads" element={<DownloadManagerPage />} />
            <Route path="/eviction" element={<EvictionPage />} />
            <Route path="/events" element={<EventSystemPage />} />
            <Route path="/gallery" element={<ImageGalleryPage />} />
            <Route path="/signed-urls" element={<SignedUrlsPage />} />
            <Route path="/video" element={<VideoPlayerPage />} />
            <Route path="/video-sw" element={<VideoStreamSWPage />} />
            <Route path="/streaming" element={<StreamingDemoPage />} />
          </Routes>
        </main>

        <StateDrawer open={drawerOpen} />
        <button className="drawer-toggle" onClick={toggleDrawer} title="Toggle state drawer">
          {drawerOpen ? "\u00D7" : "\u2261"}
        </button>
      </div>
    </BrowserRouter>
  );
}
