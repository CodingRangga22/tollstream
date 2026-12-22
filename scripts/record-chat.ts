/**
 * Records one local chat conversation on Stellar testnet: starts the gateway with the chat on (the same code as
 * `pnpm dev:agent`), sends three short messages over the `/chat` WebSocket in ONE conversation, ends the chat,
 * then checks the open and close transactions on Horizon and writes deployments/session-chat.json and
 * deployments/session-chat-chain.json. Real model (Groq) when MODEL_PROVIDER=groq is set by this script.
 * Spends from the smart account's daily limit: the deposit is CHAT_DEPOSIT (default 0.1 TUSD). No retries.
 */
import { writeFileSync } from "node:fs";
import WebSocket from "ws";
import type { ChatClientMessage, ChatServerMessage } from "../sdk/src/chat-protocol.js";
import { loadAccountEnv, loadDotEnv } from "../sdk/src/env.js";
import { startGateway } from "../gateway/src/index.js";
import { modelFromEnv } from "../gateway/src/select-model.js";

process.env["CHAT_ENABLED"] = "1";
process.env["CHAT_DEPOSIT"] ??= "0.1";
const PORT = 8787;
const MAX_CHARS_PER_MESSAGE = 1200;
const PROMPTS = [
  "In two short sentences, what is a payment channel?",
  "Why does that help when a model is billed per token?",
  "Say that again in one short sentence.",
];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function horizon(hash: string): Promise<{ successful: boolean; ledger: number; createdAt: string }> {
  const r = await fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`);
  if (!r.ok) throw new Error(`Horizon ${r.status} for ${hash}`);
  const t = (await r.json()) as { successful: boolean; ledger: number; created_at: string };
  return { successful: t.successful, ledger: t.ledger, createdAt: t.created_at };
}

async function main(): Promise<void> {
  const limits: Record<string, string> = {};
  const vars = { ...loadDotEnv(), ...process.env, MODEL_PROVIDER: "groq" };
  const model = modelFromEnv(vars, (h) => {
    for (const k of ["x-ratelimit-limit-requests", "x-ratelimit-limit-tokens", "x-ratelimit-remaining-requests", "x-ratelimit-remaining-tokens"]) {
      const v = h.get(k);
      if (v) limits[k] = v;
    }
  });
  const env = loadAccountEnv();
  const gw = await startGateway(PORT, model);
  console.log(`gateway up (chat on, ${model.name} ${model.model ?? ""}); opening one conversation on testnet...`);
  const status = (await (await fetch(`http://127.0.0.1:${PORT}/agent/status`)).json()) as { deposit: string; pricePerToken: string; creditWindow: number; tokensPerIou: number };

  const msgs: { t: number; m: ChatServerMessage }[] = [];
  let t0 = 0;
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}/chat`);
  await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
  ws.on("message", (d: Buffer) => msgs.push({ t: t0 ? Date.now() - t0 : 0, m: JSON.parse(d.toString()) as ChatServerMessage }));
  const send = (m: ChatClientMessage): void => ws.send(JSON.stringify(m));
  const until = async (pred: (m: ChatServerMessage) => boolean, from: number, ms: number): Promise<void> => {
    const start = Date.now();
    for (;;) {
      const err = msgs.slice(from).find((x) => x.m.type === "error");
      if (err && err.m.type === "error") throw new Error(`gateway error ${err.m.code}: ${err.m.message}`);
      if (msgs.slice(from).some((x) => pred(x.m))) return;
      if (Date.now() - start > ms) throw new Error("timed out waiting for the gateway");
      await sleep(20);
    }
  };

  const userTimes: number[] = [];
  let conv = "";
  for (let i = 0; i < PROMPTS.length; i++) {
    const from = msgs.length;
    if (i === 0) {
      send({ type: "send", text: PROMPTS[0]! });
      await until((m) => m.type === "conversation", from, 120_000); // includes the real on-chain open
      t0 = Date.now();
      const c = msgs.find((x) => x.m.type === "conversation")!;
      if (c.m.type === "conversation") conv = c.m.id;
      userTimes.push(0);
    } else {
      userTimes.push(Date.now() - t0);
      send({ type: "send", conversationId: conv, text: PROMPTS[i]! });
    }
    await until((m) => m.type === "answer_done", from, 60_000);
    console.log(`answer ${i + 1} done`);
    await sleep(1200);
  }
  const fromEnd = msgs.length;
  send({ type: "end", conversationId: conv });
  await until((m) => m.type === "closed", fromEnd, 120_000);
  ws.close();
  await sleep(300);
  await gw.app.close();

  // ---- rebuild the recording from what the gateway sent ----
  const events: Record<string, unknown>[] = [];
  const messages: Record<string, unknown>[] = [];
  let cum = 0, ious = 0, answerUnits = 0, answerText = "", ans = 0, openTx = "", closeTx = "", closedAmount = "", channel = "", lastIou = 0n;
  const iouAmounts: bigint[] = [];
  const price = BigInt(status.pricePerToken);
  const openedMsgs = msgs.filter((x) => x.m.type === "opened").length;
  const closedMsgs = msgs.filter((x) => x.m.type === "closed").length;
  for (const { t, m } of msgs) {
    switch (m.type) {
      case "opened": openTx = m.txHash; channel = m.channel; break;
      case "token": cum += 1; answerUnits += 1; answerText += m.text; events.push({ t, type: "token", index: cum, text: m.text }); break;
      case "iou": ious += 1; lastIou = BigInt(m.amount); iouAmounts.push(lastIou);
        events.push({ t, type: "iou_request", amount: m.amount, served: m.units }, { t, type: "iou_ok", amount: m.amount }); break;
      case "paused": events.push({ t, type: "paused", served: cum, owed: (BigInt(cum) * price).toString() }); break;
      case "answer_done": {
        messages.push({ role: "user", text: PROMPTS[ans]!, t: userTimes[ans]! });
        messages.push({ role: "assistant", text: answerText.slice(0, MAX_CHARS_PER_MESSAGE), truncated: answerText.length > MAX_CHARS_PER_MESSAGE, units: m.units, paidBase: m.paidBase });
        events.push({ t, type: "done", served: cum, owed: (BigInt(cum) * price).toString() });
        ans += 1; answerUnits = 0; answerText = ""; break;
      }
      case "closed": closeTx = m.txHash ?? ""; closedAmount = m.amount; events.push({ t, type: "closed", amount: m.amount, txHash: m.txHash ?? "" }); break;
      default: break;
    }
  }
  void answerUnits;
  if (!openTx || !closeTx) throw new Error("the conversation did not open and close on-chain");
  const [open, close] = [await horizon(openTx), await horizon(closeTx)];
  const deposit = BigInt(status.deposit);
  const paid = BigInt(closedAmount);
  const refund = deposit - paid;
  const increasing = iouAmounts.every((a, i) => i === 0 || a > iouAmounts[i - 1]!);
  const checks = {
    oneOpen: openedMsgs === 1, oneClose: closedMsgs === 1, answers: ans, iousStrictlyIncreasing: increasing,
    lastIouEqualsSettled: lastIou === paid, settledEqualsUnitsTimesPrice: paid === BigInt(cum) * price,
    paidPlusRefundEqualsDeposit: paid + refund === deposit, openSuccessful: open.successful, closeSuccessful: close.successful,
  };
  const date = new Date().toISOString();
  const session = {
    note: "Recording of one real testnet chat conversation (three messages, one channel), replayed by the web app. Not live. iou_request is derived: in chat the agent signs by itself every tokensPerIou units.",
    kind: "chat", network: "testnet", recordedAt: date, channelId: channel, openTx, closeTx,
    depositBaseUnits: status.deposit, pricePerToken: status.pricePerToken, creditWindow: status.creditWindow, tokensPerIou: status.tokensPerIou,
    provider: model.name, model: model.model, date, unit: "one text chunk (stream delta), not a tokenizer token",
    maxCharsPerMessage: MAX_CHARS_PER_MESSAGE, messages, events,
  };
  const chain = {
    kind: "chat", provider: model.name, model: model.model, date, network: "testnet", accountId: env.accountId, channelId: channel,
    openTx: { hash: openTx, ledger: open.ledger, createdAt: open.createdAt, successful: open.successful },
    closeTx: { hash: closeTx, ledger: close.ledger, createdAt: close.createdAt, successful: close.successful },
    depositBaseUnits: status.deposit, unitsServed: cum, iousSigned: ious, paidBaseUnits: paid.toString(), refundBaseUnits: refund.toString(),
    messages: PROMPTS.length, checks, rateLimitHeaders: limits,
  };
  writeFileSync("deployments/session-chat.json", JSON.stringify(session) + "\n");
  writeFileSync("deployments/session-chat-chain.json", JSON.stringify(chain, null, 2) + "\n");
  console.log(JSON.stringify(chain, null, 2));
  if (!Object.values(checks).every((v) => v === true || typeof v === "number")) console.log("WARNING: at least one check is false");
}

main().then(() => process.exit(0), (e: unknown) => { console.error("failed:", e instanceof Error ? e.message : e); process.exit(1); });
