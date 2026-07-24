import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { cache } from "./cache.ts";

// Request persistent storage to reduce silent eviction risk
if (navigator.storage?.persist) {
  navigator.storage.persist().then((granted) => {
    if (granted) console.log("[MediaCache Demo] Persistent storage granted");
  });
}

// Diagnostic: expose cache.get on window for console testing
(window as any).testCache = async () => {
  console.log("[diag] Starting cache.get test...");
  try {
    const res = await fetch("/api/media/image-1.jpg");
    console.log("[diag] Raw fetch:", res.status, "size:", res.headers.get("Content-Length"));
  } catch (e) {
    console.error("[diag] Raw fetch failed:", e);
  }
  try {
    console.log("[diag] Calling cache.get...");
    const result = await cache.get("/api/media/image-1.jpg", { strategy: "network-only" });
    console.log("[diag] cache.get succeeded:", result.status, "size:", result.metadata.size);
  } catch (e) {
    console.error("[diag] cache.get failed:", e);
  }
};
console.log("[diag] Demo loaded. Run window.testCache() in console to diagnose.");

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
