import { loadEnv } from "../../sdk/src/env.js";
import { StellarChainPort } from "./chain-port.js";
import { buildGateway } from "./server.js";
import { CommitmentStore } from "./store.js";
import { modelFromEnv } from "./select-model.js";
import { settleClosing } from "./watcher.js";
import type { ModelProvider } from "./model.js";

export const PRICE_PER_TOKEN = 200n; // 0.00002 TUSD per token ($20 per million), same as site/index.html

export async function startGateway(port = Number(process.env.GATEWAY_PORT ?? 8787), model: ModelProvider = modelFromEnv()) {
  const env = loadEnv();
  const store = new CommitmentStore(process.env.GATEWAY_DB ?? "./gateway.db");
  const chain = new StellarChainPort(env.chain, env.provider);
  const app = await buildGateway({
    chain,
    store,
    meter: {
      providerPublicKey: env.provider.publicKey(),
      passphrase: env.chain.passphrase,
      pricePerToken: PRICE_PER_TOKEN,
      creditWindow: 48,
    },
    model,
    tokensPerIou: 16,
    tokenDelayMs: 20,
    pauseTimeoutMs: 15_000,
  });
  let cursor: number | undefined;
  const timer = setInterval(() => {
    settleClosing(chain, store, cursor)
      .then((r) => {
        cursor = r.cursor;
        for (const s of r.settled) console.log(`[gateway] settled ${s.channel} for ${s.amount} (tx ${s.txHash})`);
      })
      .catch((e: unknown) => console.error("[gateway] watcher:", e instanceof Error ? e.message : e));
  }, 10_000);
  app.addHook("onClose", async () => { clearInterval(timer); store.close(); });
  await app.listen({ port, host: "127.0.0.1" });
  return { app, port, env };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, "/")}` || process.argv[1]?.endsWith("gateway/src/index.ts")) {
  startGateway().then((g) => console.log(`[gateway] listening on :${g.port}, provider ${g.env.provider.publicKey()}`));
}
