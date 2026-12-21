import { readFileSync, writeFileSync } from "node:fs";
import { addr, contractLink, txLink, view, type ChainConfig } from "../../sdk/src/chain.js";
import { openChannel } from "../../sdk/src/channel.js";
import { streamCompletion, type StreamResult } from "../../sdk/src/client.js";
import { loadAccountEnv, loadEnv, type Env } from "../../sdk/src/env.js";
import { openChannelAsAccount, proveRejections } from "../../sdk/src/account-channel.js";
import { PolicyRejection } from "../../sdk/src/smart-account.js";
import { PRICE_PER_TOKEN, startGateway } from "../../gateway/src/index.js";

const DEPOSIT = 5_000_000n; // 0.5 TUSD
const PORT = 8787;
const fmt = (n: bigint): string => (Number(n) / 1e7).toFixed(7);
const log = (m: string): void => console.log(m);

async function balance(cfg: ChainConfig, token: string, who: string, source: string): Promise<bigint> {
  // `who` may be a contract (the smart account); simulations need a classic account as source.
  return BigInt((await view(cfg, source, token, "balance", [addr(who)])) as bigint);
}

function saveDemo(section: string, data: unknown): void {
  const file = "deployments/testnet.json";
  const dep = JSON.parse(readFileSync(file, "utf8")) as { demo?: Record<string, unknown> | null };
  dep.demo = { ...(dep.demo ?? {}), [section]: data };
  writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
}

/** One recorded moment of a real session, replayed by the web app. `t` is ms since the stream started. */
export type RecordedEvent =
  | { t: number; type: "token"; index: number; text: string }
  | { t: number; type: "iou_request"; amount: string; served: number }
  | { t: number; type: "iou_ok"; amount: string }
  | { t: number; type: "client_withhold"; served: number; forMs: number }
  | { t: number; type: "paused"; served: number; owed: string }
  | { t: number; type: "resumed" }
  | { t: number; type: "done"; served: number; owed: string }
  | { t: number; type: "closed"; amount: string; txHash: string };

/** Streams ~300 tokens, withholding payment for 4 s after token 64 so the pause is visible. */
async function stream(env: Env, channelId: string, rec: RecordedEvent[] = []): Promise<{ result: StreamResult; ious: number }> {
  log("   The agent signs a cumulative IOU every 16 tokens; it stops signing for 4 s after token 64.");
  let ious = 0;
  let withheld = false;
  const t0 = Date.now();
  const result = await streamCompletion({
    gatewayUrl: `ws://127.0.0.1:${PORT}/stream`,
    channelId,
    commitmentKey: env.commitment,
    passphrase: env.chain.passphrase,
    prompt: "Explain pay-per-token payments.",
    maxTokens: 300,
    beforeSign: async (req) => {
      if (req.served >= 64 && !withheld) {
        withheld = true;
        log(`   [client] withholding payment from token ${req.served} for 4 s...`);
        rec.push({ t: Date.now() - t0, type: "client_withhold", served: req.served, forMs: 4000 });
        await new Promise((r) => setTimeout(r, 4000));
      }
      ious += 1;
    },
    onMessage: (m) => {
      const now = Date.now() - t0;
      if (m.type === "token") rec.push({ t: now, type: "token", index: m.index, text: m.text });
      else if (m.type === "iou_request") rec.push({ t: now, type: "iou_request", amount: m.amount, served: m.served });
      else if (m.type === "iou_ok") rec.push({ t: now, type: "iou_ok", amount: m.amount });
      else if (m.type === "paused") rec.push({ t: now, type: "paused", served: m.served, owed: m.owed });
      else if (m.type === "resumed") rec.push({ t: now, type: "resumed" });
      else if (m.type === "done") rec.push({ t: now, type: "done", served: m.served, owed: m.owed });
      else if (m.type === "closed") rec.push({ t: now, type: "closed", amount: m.amount, txHash: m.txHash });
      const s = (now / 1000).toFixed(1).padStart(5);
      if (m.type === "paused") log(`   [${s}s] gateway PAUSED at token ${m.served}: credit window used up, owed ${m.owed}`);
      else if (m.type === "resumed") log(`   [${s}s] gateway RESUMED after a valid IOU`);
      else if (m.type === "error") log(`   [${s}s] gateway error ${m.code}: ${m.message}`);
    },
  });
  log(`   served ${result.served} tokens, ${ious} IOUs signed, owed ${result.owed} (${fmt(result.owed)} TUSD)`);
  return { result, ious };
}

async function settled(env: Env, who: string, before: bigint, result: StreamResult, channelId: string): Promise<void> {
  const closed = result.closed;
  if (!closed) throw new Error("gateway did not settle");
  log("   Gateway settled the highest IOU on-chain; the rest was refunded.");
  log(`   close tx ${txLink(closed.txHash)}`);
  const after = await balance(env.chain, env.tokenId, who, env.provider.publicKey());
  log(`   provider received ${fmt(closed.amount)} TUSD; payer spent ${fmt(before - after)} TUSD`);
  log(`   channel ${contractLink(channelId)}`);
}

function saveSession(file: string, opened: { channelId: string; txHash: string }, result: StreamResult, rec: RecordedEvent[]): void {
  writeFileSync(file, JSON.stringify({
    note: "Recording of a real testnet session, replayed by the web app. Mock model text.",
    network: "testnet", recordedAt: new Date().toISOString(), channelId: opened.channelId,
    openTx: opened.txHash, closeTx: result.closed?.txHash, depositBaseUnits: DEPOSIT.toString(),
    pricePerToken: PRICE_PER_TOKEN.toString(), creditWindow: 48, tokensPerIou: 16, events: rec,
  }) + "\n");
  log(`   Saved the session recording to ${file}`);
}

async function demo(): Promise<void> {
  const env = loadEnv();
  const gw = await startGateway(PORT);
  log(`Tollstream demo (testnet, unaudited). Price ${PRICE_PER_TOKEN} base units/token, credit window 48 tokens.`);
  const before = await balance(env.chain, env.tokenId, env.agent.publicKey(), env.provider.publicKey());
  log(`\n1) Opening a channel with a ${fmt(DEPOSIT)} TUSD deposit (plain funded account)...`);
  const opened = await openChannel(env.chain, {
    factoryId: env.factoryId, tokenId: env.tokenId, funder: env.agent,
    providerPublicKey: env.provider.publicKey(), commitmentPublicKey: env.commitment.publicKey(),
    amount: DEPOSIT, refundWaitingPeriod: 100,
  });
  log(`   channel ${opened.channelId}\n   open tx ${txLink(opened.txHash)}`);
  log("\n2) Streaming tokens.");
  const rec: RecordedEvent[] = [];
  const { result, ious } = await stream(env, opened.channelId, rec);
  log("\n3) Settlement.");
  await settled(env, env.agent.publicKey(), before, result, opened.channelId);
  saveDemo("coreLoop", {
    channelId: opened.channelId, openTx: opened.txHash, closeTx: result.closed?.txHash,
    tokensServed: result.served, ious, pricePerToken: PRICE_PER_TOKEN.toString(),
    paidBaseUnits: result.closed?.amount.toString(), at: new Date().toISOString(),
  });
  log("\n   Saved tx hashes to deployments/testnet.json");
  saveSession("deployments/session.json", opened, result, rec);
  await gw.app.close();
}

async function guardrails(): Promise<void> {
  const env = loadAccountEnv();
  log(`Guardrails demo: the agent key may only spend through the smart account ${env.accountId}`);
  log("Rules: approved provider list + 1 TUSD per channel + 3 TUSD per day + expiry. Testnet, unaudited.\n");

  log("1) Attempts the policies must reject (submitted as real transactions so the failure is on-chain):");
  const proofs = await proveRejections(env, DEPOSIT, 20_000_000n);
  for (const p of proofs) {
    log(`   x ${p.name}\n     attempt: ${p.attempt}\n     result:  ${p.failed.status}, ${p.failed.reason}\n     tx:      ${txLink(p.failed.hash)}`);
  }
  saveDemo("rejections", proofs.map((p) => ({ name: p.name, attempt: p.attempt, txHash: p.failed.hash, status: p.failed.status, contractErrors: p.failed.contractErrors, reason: p.failed.reason })));

  log("\n2) The same agent key opens a channel with the approved provider, within the cap:");
  const gw = await startGateway(PORT);
  const before = await balance(env.chain, env.tokenId, env.accountId, env.provider.publicKey());
  const opened = await openChannelAsAccount(env, DEPOSIT);
  log(`   channel ${opened.channelId}\n   open tx ${txLink(opened.txHash)}`);
  log("\n3) Streaming and settlement.");
  const rec: RecordedEvent[] = [];
  const { result, ious } = await stream(env, opened.channelId, rec);
  await settled(env, env.accountId, before, result, opened.channelId);
  saveDemo("guardrails", {
    accountId: env.accountId, channelId: opened.channelId, openTx: opened.txHash, closeTx: result.closed?.txHash,
    tokensServed: result.served, ious, paidBaseUnits: result.closed?.amount.toString(), at: new Date().toISOString(),
  });
  log("\n   Saved tx hashes to deployments/testnet.json");
  saveSession("deployments/session-guardrails.json", opened, result, rec);
  await gw.app.close();
}

/** Shows the readable simulation-time rejection a wallet UI would get before anything is sent. */
async function rejectedOpen(): Promise<void> {
  const env = loadAccountEnv();
  const stranger = (await import("@stellar/stellar-sdk")).Keypair.random().publicKey();
  try {
    await openChannelAsAccount(env, DEPOSIT, stranger);
    log("unexpected: the open was accepted");
  } catch (e) {
    if (e instanceof PolicyRejection) log(`open to ${stranger} was refused: ${e.message}`);
    else throw e;
  }
}

async function main(): Promise<void> {
  const cmd = process.argv[2];
  if (cmd === "demo") return demo();
  if (cmd === "guardrails") return guardrails();
  if (cmd === "rejected-open") return rejectedOpen();
  if (cmd === "gateway") {
    const g = await startGateway();
    console.log(`gateway on :${g.port}, provider ${g.env.provider.publicKey()}`);
    return;
  }
  console.log("usage: tollstream <demo|guardrails|rejected-open|gateway>");
}

main().catch((e: unknown) => {
  console.error("error:", e instanceof Error ? e.message : e);
  process.exit(1);
});
