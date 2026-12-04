import adapter from "@sveltejs/adapter-static";
import { vitePreprocess } from "@sveltejs/vite-plugin-svelte";

/** @type {import('@sveltejs/kit').Config} */
const config = {
  preprocess: vitePreprocess(),
  kit: {
    // A single-page app: every route falls back to index.html, the server (Hono) serves it from dist/dashboard.
    adapter: adapter({ pages: "build", assets: "build", fallback: "index.html", precompress: false, strict: true }),
    alias: {
      // Wire types are owned by the NeuroLink server; type-only imports are erased at build time.
      "@nl-types": "../src/lib/types/dashboard.ts",
    },
    // Hashed asset directory the server caches as immutable.
    appDir: "_app",
  },
};

export default config;
