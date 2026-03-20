const SW_PATH = "/sw-simulator.js";

export async function registerSimulatorSW(): Promise<ServiceWorkerRegistration | null> {
  if (!("serviceWorker" in navigator)) {
    console.warn("[MediaCache Demo] Service Workers not supported — using Vite middleware fallback");
    return null;
  }

  try {
    const registration = await navigator.serviceWorker.register(SW_PATH, {
      scope: "/",
      type: "module",
    });

    if (registration.installing) {
      await new Promise<void>((resolve) => {
        registration.installing!.addEventListener("statechange", function handler() {
          if (this.state === "activated") {
            this.removeEventListener("statechange", handler);
            resolve();
          }
        });
      });
    }

    console.log("[MediaCache Demo] Service Worker simulator registered:", registration.scope);
    return registration;
  } catch (err) {
    console.warn("[MediaCache Demo] SW registration failed, falling back to Vite middleware:", err);
    return null;
  }
}

export function updateSimulatorConfig(config: Record<string, unknown>): void {
  navigator.serviceWorker?.controller?.postMessage({
    type: "UPDATE_CONFIG",
    config,
  });
}
