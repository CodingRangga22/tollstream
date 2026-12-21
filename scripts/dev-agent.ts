/**
 * `pnpm dev:agent`: the local gateway with the chat turned on, plus the web app's dev server.
 * Model: MODEL_PROVIDER from .env (mock by default). Chain: Stellar testnet (needs `pnpm bootstrap` and
 * `pnpm setup:account`), or CHAT_CHAIN=fake for an in-memory chain with no transactions.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

const env = { ...process.env, CHAT_ENABLED: "1" };
const kids: ChildProcess[] = [];
const run = (cmd: string, args: string[], cwd?: string): ChildProcess => {
  const k = spawn(cmd, args, { stdio: "inherit", env, ...(cwd ? { cwd } : {}) });
  kids.push(k);
  k.on("exit", (code) => { if (code) { console.error(`${args.join(" ")} exited with ${code}`); stop(code); } });
  return k;
};
function stop(code = 0): void {
  for (const k of kids) k.kill();
  process.exit(code);
}
process.on("SIGINT", () => stop());
process.on("SIGTERM", () => stop());

console.log("Tollstream local chat. Testnet only, unaudited.");
console.log("Open http://localhost:5173/app/#/agent  (gateway on http://localhost:8787, localhost only)");
run(process.execPath, ["--import", "tsx", "gateway/src/index.ts"]);
// vite is a dependency of the web package: run it from there, with this node (no shell).
const vite = join(process.cwd(), "web", "node_modules", "vite", "bin", "vite.js");
run(process.execPath, [vite], "web");
