import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

// In development the page runs on Vite and the API on a NeuroLink server; same-origin in production.
const api = process.env.NEUROLINK_URL ?? "http://127.0.0.1:8788";
// The mock API has no transcription and no WebSocket: the voice routes go to a real NeuroLink server.
const voice = process.env.NEUROLINK_VOICE_URL ?? "http://127.0.0.1:8788";

export default defineConfig({
  plugins: [sveltekit()],
  server: {
    port: 5180,
    strictPort: false,
    proxy: {
      "/api/agent/transcribe": { target: voice, changeOrigin: false, ws: true },
      "/v1/audio": { target: voice, changeOrigin: false, ws: true },
      "/api": { target: api, changeOrigin: false, ws: true },
      "/v1": { target: api, changeOrigin: false, ws: true },
    },
  },
});
