/** One static site for Cloudflare Pages: dist/ = contents of site/, dist/app/ = web app. Run after `vite build`. */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";

if (!existsSync("web/dist/index.html")) throw new Error("web/dist is missing: run `pnpm --filter web build` first");
rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });
cpSync("site", "dist", { recursive: true }); // landing page and its static files (og-image.png) at the root
cpSync("web/dist", "dist/app", { recursive: true });
console.log("assembled dist/ (landing at /, web app at /app/)");
