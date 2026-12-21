import { defineConfig } from "vite";

// Static build for Cloudflare Pages. Relative base so it also works from any sub-path.
export default defineConfig({ base: "./", build: { outDir: "dist", sourcemap: false } });
