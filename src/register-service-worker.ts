/// <reference types="vite/client" />

// Development uses fresh Vite assets so it never registers a production worker.
if ('serviceWorker' in navigator && import.meta.env.PROD) {
  navigator.serviceWorker.register('./sw.js').catch((error) => console.warn('SW registration failed', error));
}
