import { writeFileSync, readFileSync } from "node:fs";
import { contractLink, txLink, view, addr, type ChainConfig } from "../../sdk/src/chain.js";
import { openChannel } from "../../sdk/src/channel.js";
import { streamCompletion } from "../../sdk/src/client.js";
import { loadEnv } from "../../sdk/src/env.js";
import { PRICE_PER_TOKEN, startGateway } from "../../gateway/src/index.js";

const DEPOSIT = 5_000_000n; // 0.5 TUSD
const REFUND_WAITING_PERIOD = 100; // ledgers
const fmt = (n: bigint): string => (Number(n) / 1e7).toFixed(7);
const log = (m: string): void => console.log(m);

async function balance(cfg: ChainConfig, token: string, who: string): Promise<bigint> {
  return BigInt((await view(cfg, who, token, "balance", [addr(who)])) as bigint);
}

async function demo(): Promise<void> {
  const env = loadEnv();
  const port = 8787;
  const gw = await startGateway(port);
  log(`Tollstream demo (testnet, unaudited). Price ${PRICE_PER_TOKEN} base units/token, credit window 48 tokens.`);

  const before = await balance(env.chain, env.tokenId, env.agent.publicKey());
  log(`\n1) Opening a channel with a ${fmt(DEPOSIT)} TUSD deposit...`);
  const opened = await openChannel(env.chain, {
    factoryId: env.factoryId,
    tokenId: env.tokenId,
    funder: env.agent,
    providerPublicKey: env.provider.publicKey(),
    commitmentPublicKey: env.commitment.publicKey(),
    amount: DEPOSIT,
    refundWaitingPeriod: REFUND_WAITING_PERIOD,
  });
  log(`   channel ${opened.channelId}\n   open tx ${txLink(opened.txHash)}`);

  log("\n2) Streaming ~300 tokens; the agent signs a cumulative IOU every 16 tokens.");
  log("   The client stops signing for 4 s after token 64 so you can see the stream pause.");
  let ious = 0;
  let withheld = false;
  const t0 = Date.now();
  const result = await streamCompletion({
    gatewayUrl: `ws://127.0.0.1:${port}/stream`,
    channelId: opened.channelId,
    commitmentKey: env.commitment,
    passphrase: env.chain.passphrase,
    prompt: "Explain pay-per-token payments.",
    maxTokens: 300,
    beforeSign: async (req) => {
      if (req.served >= 64 && !withheld) {
        withheld = true;
        log(`   [client] withholding payment from token ${req.served} for 4 s...`);
        await new Promise((r) => setTimeout(r, 4000));
      }
      ious += 1;
    },
    onMessage: (m) => {
      const s = ((Date.now() - t0) / 1000).toFixed(1).padStart(5);
      if (m.type === "paused") log(`   [${s}s] gateway PAUSED at token ${m.served}: credit window used up, owed ${m.owed}`);
      else if (m.type === "resumed") log(`   [${s}s] gateway RESUMED after a valid IOU`);
      else if (m.type === "iou_ok") log(`   [${s}s] IOU accepted: cumulative ${m.amount}`);
      else if (m.type === "error") log(`   [${s}s] gateway error ${m.code}: ${m.message}`);
    },
  });
  log(`   served ${result.served} tokens, ${ious} IOUs signed, owed ${result.owed} (${fmt(result.owed)} TUSD)`);
  log(`   first words: "${result.text.slice(0, 70).trim()}..."`);

  const closed = result.closed;
  if (!closed) throw new Error("gateway did not settle");
  log("\n3) Gateway settled the highest IOU on-chain and the rest was refunded.");
  log(`   close tx ${txLink(closed.txHash)}`);
  const after = await balance(env.chain, env.tokenId, env.agent.publicKey());
  const provider = await balance(env.chain, env.tokenId, env.provider.publicKey());
  log(`   provider received ${fmt(closed.amount)} TUSD (balance ${fmt(provider)}); agent spent ${fmt(before - after)} TUSD`);
  log(`   channel ${contractLink(opened.channelId)}`);

  const file = "deployments/testnet.json";
  const dep = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  dep.demo = {
    ...(dep.demo as object | null),
    coreLoop: {
      channelId: opened.channelId,
      openTx: opened.txHash,
      closeTx: closed.txHash,
      tokensServed: result.served,
      ious,
      paidBaseUnits: closed.amount.toString(),
      at: new Date().toISOString(),
    },
  };
  writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
  log("\n   Saved tx hashes to deployments/testnet.json");
  await gw.app.close();
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "demo") return demo();
  if (cmd === "gateway") {
    const g = await startGateway();
    console.log(`gateway on :${g.port}, provider ${g.env.provider.publicKey()}`);
    return;
  }
  console.log("usage: tollstream <demo|gateway>");
}

main().catch((e: unknown) => {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
