import { loadDotEnv, loadEnv, loadAccountEnv } from "../../sdk/src/env.js";
import { FakeBackend, stellarAgent } from "./agent-port.js";
import { ChatStore } from "./chat-store.js";
import { CHAT_DEFAULTS, depositFromEnv, type ChatConfig } from "./chat.js";
import { StellarChainPort } from "./chain-port.js";
import { buildGateway } from "./server.js";
import { CommitmentStore } from "./store.js";
import { modelFromEnv } from "./select-model.js";
import { settleClosing } from "./watcher.js";
import type { ModelProvider } from "./model.js";
import type { ChainPort } from "./ports.js";
import type { MeterConfig } from "./meter.js";

export const PRICE_PER_TOKEN = 200n; // 0.00002 TUSD per token ($20 per million), same as site/index.html

/**
 * CHAT_ENABLED=1 adds the localhost chat (`pnpm dev:agent`). CHAT_CHAIN=fake runs it against an in-memory fake
 * chain: no network, no transactions, for UI development. The default chain is the real testnet.
 */
export async function startGateway(port = Number(process.env.GATEWAY_PORT ?? 8787), model: ModelProvider = modelFromEnv()) {
  const vars = { ...loadDotEnv(), ...process.env };
  const chatOn = vars["CHAT_ENABLED"] === "1";
  const fake = chatOn && vars["CHAT_CHAIN"] === "fake";
  const fakeBackend = fake ? new FakeBackend() : undefined;
  const env = fake ? undefined : loadEnv();
  const chain: ChainPort = fakeBackend ?? new StellarChainPort(env!.chain, env!.provider);
  const meter: MeterConfig = {
    providerPublicKey: fakeBackend ? fakeBackend.provider.publicKey() : env!.provider.publicKey(),
    passphrase: fakeBackend ? fakeBackend.passphrase : env!.chain.passphrase,
    pricePerToken: PRICE_PER_TOKEN,
    creditWindow: 48,
  };
  const store = new CommitmentStore(fake ? ":memory:" : process.env.GATEWAY_DB ?? "./gateway.db");
  let chat: ChatConfig | undefined;
  let history: ChatStore | undefined;
  if (chatOn) {
    history = new ChatStore(process.env.GATEWAY_DB ?? "./gateway.db");
    chat = {
      agent: fakeBackend ?? stellarAgent(loadAccountEnv()),
      history,
      deposit: depositFromEnv(vars["CHAT_DEPOSIT"]),
      ratePerMin: Number(vars["CHAT_RATE_PER_MIN"] ?? CHAT_DEFAULTS.ratePerMin),
      idleMs: Number(vars["CHAT_IDLE_MS"] ?? CHAT_DEFAULTS.idleMs),
      maxUnits: CHAT_DEFAULTS.maxUnits,
      contextMessages: CHAT_DEFAULTS.contextMessages,
      maxChars: CHAT_DEFAULTS.maxChars,
      dailyLimit: CHAT_DEFAULTS.dailyLimit,
      chainLabel: fake ? "fake" : "testnet",
    };
  }
  const app = await buildGateway({
    chain, store, meter, model,
    ...(chat ? { chat } : {}),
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
  app.addHook("onClose", async () => { clearInterval(timer); store.close(); history?.close(); });
  await app.listen({ port, host: "127.0.0.1" });
  return { app, port, provider: meter.providerPublicKey, chat: chatOn, chain: fake ? "fake" : "testnet" };
}

if (process.argv[1]?.replace(/\\/g, "/").endsWith("gateway/src/index.ts")) {
  startGateway().then((g) => console.log(`[gateway] listening on :${g.port}, provider ${g.provider}${g.chat ? `, local chat on (${g.chain} chain)` : ""}`));
}
