import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { cache } from "./cache.ts";

// Register SW (simulator + media-cache fetch handler).
// In production the SW is the only /api/* handler. In dev, Vite middleware
// also handles /api/* so the simulator is redundant, but we register anyway
// so the media-cache SW-serving path is exercised during development.
//
// Original dev-mode logic (uncomment to disable SW in dev):
// if (import.meta.env.PROD) {
//   import("./sw-register.ts").then(({ registerSimulatorSW }) => {
//     registerSimulatorSW().catch(console.error);
//   });
// }
// if ("serviceWorker" in navigator && import.meta.env.DEV) {
//   navigator.serviceWorker.getRegistrations().then((regs) => {
//     for (const reg of regs) reg.unregister();
//   });
// }
import("./sw-register.ts").then(({ registerSimulatorSW }) => {
  registerSimulatorSW().catch(console.error);
});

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
