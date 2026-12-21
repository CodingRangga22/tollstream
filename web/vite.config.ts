import { defineConfig } from "vite";

// The app is served under /app/ (the landing page is /). See scripts/assemble-pages.ts.
export default defineConfig({ base: "/app/", build: { outDir: "dist", sourcemap: false } });
