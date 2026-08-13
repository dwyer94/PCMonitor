import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// In production the backend serves this bundle from its own origin, because
// LHM sets no CORS headers and a cross-origin frontend cannot exist here at
// all. The dev server must not diverge from that: everything the app fetches
// is a same-origin relative path (`/api/...`, `/ws`), and the proxy below is
// what makes those paths resolve during development. There is deliberately no
// API base URL, no `VITE_BACKEND` in the client code, and no CORS middleware
// on the backend — if any of those existed, dev would be testing a topology
// that production never runs.
const BACKEND = process.env.PCMON_BACKEND ?? "http://127.0.0.1:8088";

export default defineConfig({
  plugins: [react()],
  server: {
    port: 5173,
    strictPort: true,
    proxy: {
      "/api": { target: BACKEND, changeOrigin: false },
      // ws:true is the whole point — without it the upgrade request is
      // proxied as plain HTTP and the live feed silently never connects.
      "/ws": { target: BACKEND, ws: true },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: true,
  },
});
