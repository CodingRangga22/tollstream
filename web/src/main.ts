import "./style.css";
import { renderMeter } from "./meter-view.js";
import { renderGuardrails, renderReceipts } from "./data-views.js";
import { renderAgent } from "./agent-view.js";
import { installReplaceNav } from "./nav.js";

const routes = { agent: renderAgent, meter: renderMeter, guardrails: renderGuardrails, receipts: renderReceipts } as const;
type Route = keyof typeof routes;

let dispose: (() => void) | undefined;

function current(): Route {
  const r = location.hash.replace(/^#\/?/, "");
  return r in routes ? (r as Route) : "meter";
}

async function show(): Promise<void> {
  const route = current();
  dispose?.();
  dispose = undefined;
  for (const a of document.querySelectorAll<HTMLAnchorElement>("nav a")) {
    if (a.dataset["route"] === route) a.setAttribute("aria-current", "page");
    else a.removeAttribute("aria-current");
  }
  const main = document.getElementById("main");
  if (!main) return;
  main.textContent = "Loading...";
  try {
    dispose = await routes[route](main);
  } catch (e) {
    main.textContent = `Could not load data: ${e instanceof Error ? e.message : "unknown error"}. Run "pnpm web:data" and rebuild.`;
  }
}

installReplaceNav(document, location);
window.addEventListener("hashchange", () => { void show(); window.scrollTo(0, 0); });
void show();
