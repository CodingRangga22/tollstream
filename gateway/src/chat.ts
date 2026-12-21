import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { AgentStatus, ChatClientMessage, ChatServerMessage, ChatState, ConversationSummary } from "../../sdk/src/chat-protocol.js";
import type { AgentPort } from "./agent-port.js";
import type { ChatStore } from "./chat-store.js";
import { Meter, Rejection, checkChannel, type MeterConfig } from "./meter.js";
import { ModelError, type ModelProvider } from "./model.js";
import type { ChainPort, ChannelInfo } from "./ports.js";
import type { CommitmentStore } from "./store.js";

export interface ChatConfig {
  agent: AgentPort;
  history: ChatStore;
  /** Deposit of the single channel a conversation opens, base units. Must not exceed the per-channel cap. */
  deposit: bigint;
  /** Messages accepted per minute, over the whole gateway. */
  ratePerMin: number;
  /** A conversation with no activity for this long is settled. */
  idleMs: number;
  /** Most units one answer may use. */
  maxUnits: number;
  /** Only the last N messages are sent to the model. */
  contextMessages: number;
  maxChars: number;
  /** Daily limit of the smart account policy, base units (shown in the meter, not enforced here). */
  dailyLimit: bigint;
  chainLabel: "testnet" | "fake";
  now?: () => number;
}

export interface ChatDeps {
  chat: ChatConfig;
  chain: ChainPort;
  store: CommitmentStore;
  meter: MeterConfig;
  model: ModelProvider;
  tokensPerIou: number;
  tokenDelayMs: number;
}

/** Defaults for the local chat. CHAT_DEPOSIT is in TUSD, as a decimal string, and is capped at 1 TUSD. */
export const CHAT_DEFAULTS = { depositBase: 1_000_000n, capBase: 10_000_000n, ratePerMin: 6, idleMs: 300_000, maxUnits: 300, contextMessages: 6, maxChars: 500, dailyLimit: 30_000_000n } as const;

export function depositFromEnv(v: string | undefined): bigint {
  if (!v) return CHAT_DEFAULTS.depositBase;
  if (!/^\d+(\.\d{1,7})?$/.test(v)) throw new Error(`CHAT_DEPOSIT must be a TUSD amount like 0.1, got "${v}"`);
  const [whole = "0", frac = ""] = v.split(".");
  const base = BigInt(whole) * 10_000_000n + BigInt(frac.padEnd(7, "0"));
  if (base <= 0n) throw new Error("CHAT_DEPOSIT must be above zero");
  if (base > CHAT_DEFAULTS.capBase) throw new Error("CHAT_DEPOSIT is above the 1 TUSD per-channel cap");
  return base;
}

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
export const isLocalOrigin = (origin: string | undefined): boolean => origin === undefined || LOCAL_ORIGIN.test(origin);

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

interface Conv {
  id: string;
  channel: string;
  meter: Meter;
  info: ChannelInfo;
  ious: number;
  socket: WebSocket;
  busy: boolean;
  running: Promise<void> | undefined;
  abort: AbortController | undefined;
  idle: ReturnType<typeof setTimeout> | undefined;
  settling: boolean;
}

/** Registers `/chat` (WebSocket), `/agent/status` and `/conversations` on the gateway. Localhost origins only. */
export function registerChat(app: FastifyInstance, d: ChatDeps): void {
  const c = d.chat;
  const now = c.now ?? Date.now;
  const active = new Map<string, Conv>();
  const stamps: number[] = [];
  const price = d.meter.pricePerToken;

  // Only pages served from localhost may talk to these routes. Requests without an Origin (curl) are fine: the gateway listens on 127.0.0.1.
  app.addHook("onRequest", async (req, reply) => {
    const path = req.url.split("?")[0] ?? "";
    if (!(path === "/chat" || path === "/agent/status" || path.startsWith("/conversations"))) return;
    const origin = req.headers.origin;
    if (!isLocalOrigin(origin)) return reply.code(403).send({ error: "origin not allowed" });
    if (origin) {
      void reply.header("access-control-allow-origin", origin).header("vary", "origin")
        .header("access-control-allow-methods", "GET, DELETE, OPTIONS").header("access-control-allow-headers", "content-type");
    }
    if (req.method === "OPTIONS") return reply.code(204).send();
  });

  app.get("/agent/status", async (): Promise<AgentStatus> => ({
    chat: true,
    provider: d.model.name,
    model: d.model.model ?? null,
    chain: c.chainLabel,
    deposit: c.deposit.toString(),
    maxChars: c.maxChars,
    ratePerMin: c.ratePerMin,
    contextMessages: c.contextMessages,
    maxUnits: c.maxUnits,
    idleMs: c.idleMs,
    pricePerToken: price.toString(),
    creditWindow: d.meter.creditWindow,
    tokensPerIou: d.tokensPerIou,
    dailyLimit: c.dailyLimit.toString(),
    dailyOpened: c.history.openedSince(now() - 86_400_000).toString(),
  }));

  app.get("/conversations", async (): Promise<ConversationSummary[]> =>
    c.history.list().map((r) => ({ ...r, active: active.has(r.id) })));

  app.get<{ Params: { id: string } }>("/conversations/:id", async (req, reply) => {
    const got = c.history.get(req.params.id);
    if (!got) return reply.code(404).send({ error: "no such conversation" });
    return { conversation: { ...got.conversation, active: active.has(got.conversation.id) }, messages: got.messages };
  });

  app.delete<{ Params: { id: string } }>("/conversations/:id", async (req, reply) => {
    if (active.has(req.params.id)) return reply.code(409).send({ error: "end the chat first: its channel is still open" });
    return c.history.delete(req.params.id) ? reply.code(204).send() : reply.code(404).send({ error: "no such conversation" });
  });

  app.get("/chat", { websocket: true }, (socket: WebSocket) => {
    const send = (m: ChatServerMessage): void => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m)); };
    const fail = (id: string | null, code: string, message: string): void => send({ type: "error", id, code, message });
    const state = (id: string | null, s: ChatState): void => send({ type: "status", id, state: s });

    socket.on("message", (data: Buffer) => {
      let msg: ChatClientMessage;
      try { msg = JSON.parse(data.toString()) as ChatClientMessage; } catch { return fail(null, "bad_message", "expected JSON"); }
      if (msg.type === "send") void onSend(msg).catch((e: unknown) => fail(msg.conversationId ?? null, "internal", e instanceof Error ? e.message : "error"));
      else if (msg.type === "stop") active.get(msg.conversationId)?.abort?.abort();
      else if (msg.type === "end") { const cv = active.get(msg.conversationId); if (cv) void settle(cv, "ended"); }
    });

    // A closed tab ends its conversations: the answer in flight is cut, then the channel is settled.
    socket.on("close", () => {
      for (const cv of active.values()) if (cv.socket === socket) { cv.abort?.abort(); void settle(cv, "disconnected"); }
    });

    function armIdle(cv: Conv): void {
      clearTimeout(cv.idle);
      cv.idle = setTimeout(() => { void settle(cv, "idle"); }, c.idleMs);
    }

    async function onSend(msg: Extract<ChatClientMessage, { type: "send" }>): Promise<void> {
      const text = typeof msg.text === "string" ? msg.text.trim() : "";
      if (!text) return fail(msg.conversationId ?? null, "empty_message", "type a message first");
      if (text.length > c.maxChars) return fail(msg.conversationId ?? null, "too_long", `messages are limited to ${c.maxChars} characters`);
      const t = now();
      while (stamps.length && t - (stamps[0] ?? 0) >= 60_000) stamps.shift();
      if (stamps.length >= c.ratePerMin) return fail(msg.conversationId ?? null, "rate_limited", `at most ${c.ratePerMin} messages per minute; wait a moment`);
      let cv = msg.conversationId ? active.get(msg.conversationId) : undefined;
      if (msg.conversationId && !cv) return fail(msg.conversationId, "chat_ended", "this chat is settled; start a new chat");
      if (cv?.busy) return fail(cv.id, "busy", "wait for the current answer to finish");
      stamps.push(t);
      if (!cv) {
        cv = await open(text);
        if (!cv) return;
      }
      cv.busy = true;
      clearTimeout(cv.idle);
      const conv = cv;
      conv.running = answer(conv, text).finally(() => { conv.busy = false; conv.running = undefined; if (!conv.settling) armIdle(conv); });
      await conv.running;
    }

    async function open(firstText: string): Promise<Conv | undefined> {
      state(null, "opening");
      let channelId: string;
      let txHash: string;
      let info: ChannelInfo;
      try {
        ({ channelId, txHash } = await c.agent.openChannel(c.deposit));
        info = checkChannel(await d.chain.getChannel(channelId), d.meter);
      } catch (e) {
        state(null, "idle");
        fail(null, "open_failed", e instanceof Error ? e.message : "could not open the channel");
        return undefined;
      }
      const id = randomUUID();
      const title = firstText.slice(0, 30);
      c.history.create(id, title, c.deposit, now());
      c.history.setOpened(id, channelId, txHash);
      const cv: Conv = { id, channel: channelId, meter: new Meter(channelId, info, d.store, d.meter), info, ious: 0, socket, busy: false, running: undefined, abort: undefined, idle: undefined, settling: false };
      active.set(id, cv);
      send({ type: "conversation", id, title, deposit: c.deposit.toString(), pricePerToken: price.toString(), creditWindow: d.meter.creditWindow, tokensPerIou: d.tokensPerIou });
      send({ type: "opened", id, channel: channelId, txHash });
      return cv;
    }

    /** Signs the cumulative amount for everything served so far and hands it to the meter, like the SDK client does. */
    function pay(cv: Conv): void {
      const amount = cv.meter.owed;
      if (amount <= (d.store.get(cv.channel)?.amount ?? 0n)) return;
      cv.meter.accept(cv.channel, amount, c.agent.sign(cv.channel, amount));
      cv.ious += 1;
      send({ type: "iou", id: cv.id, amount: amount.toString(), units: cv.meter.servedTokens, ious: cv.ious });
    }

    async function answer(cv: Conv, text: string): Promise<void> {
      c.history.addMessage(cv.id, "user", text, now());
      const turns = c.history.recent(cv.id, c.contextMessages).map((r) => ({ role: r.role, content: r.text }));
      const abort = new AbortController();
      cv.abort = abort;
      state(cv.id, "streaming");
      const m = cv.meter;
      const before = m.servedTokens;
      let out = "";
      let stopped = false;
      try {
        for await (const chunk of d.model.stream({ prompt: text, messages: turns, maxUnits: c.maxUnits, signal: abort.signal })) {
          if (abort.signal.aborted || socket.readyState !== socket.OPEN) break;
          if (!m.canServe()) {
            if (m.owed + price > cv.info.deposited) { fail(cv.id, "deposit_used", "this chat's channel is full: end the chat and start a new one"); break; }
            try { pay(cv); } catch { /* handled by the check below */ }
            if (!m.canServe()) { fail(cv.id, "payment_failed", "the payment could not be signed, so the stream stopped"); break; }
          }
          m.recordServed();
          out += chunk;
          send({ type: "token", id: cv.id, index: m.servedTokens - before, text: chunk });
          if (m.servedTokens % d.tokensPerIou === 0) pay(cv);
          await sleep(d.tokenDelayMs);
        }
      } catch (e) {
        if (e instanceof ModelError) fail(cv.id, e.code, e.message);
        else if (e instanceof Rejection) fail(cv.id, e.code, e.message);
        else throw e;
      } finally {
        stopped = abort.signal.aborted;
        abort.abort();
        cv.abort = undefined;
      }
      try { pay(cv); } catch (e) { fail(cv.id, "payment_failed", e instanceof Error ? e.message : "could not sign the last IOU"); }
      const units = m.servedTokens - before;
      if (out) {
        const mid = c.history.addMessage(cv.id, "assistant", out, now());
        c.history.addUsage(cv.id, mid, units, BigInt(units) * price, now());
      }
      send({ type: "answer_done", id: cv.id, units, paidBase: (BigInt(units) * price).toString(), stopped });
      state(cv.id, "idle");
    }

    async function settle(cv: Conv, reason: "ended" | "idle" | "disconnected"): Promise<void> {
      if (cv.settling) return;
      cv.settling = true;
      clearTimeout(cv.idle);
      cv.abort?.abort();
      await cv.running?.catch(() => undefined);
      state(cv.id, "settling");
      const stored = d.store.get(cv.channel);
      try {
        let txHash: string | null = null;
        let amount = 0n;
        if (stored && !stored.closed && stored.amount > 0n) {
          txHash = await d.chain.close(cv.channel, stored.amount, Buffer.from(stored.signature, "hex"));
          d.store.markClosed(cv.channel);
          amount = stored.amount;
        }
        c.history.setSettled(cv.id, txHash);
        active.delete(cv.id);
        send({ type: "closed", id: cv.id, amount: amount.toString(), txHash, reason });
        state(cv.id, "settled");
      } catch (e) {
        cv.settling = false;
        fail(cv.id, "settle_failed", e instanceof Error ? e.message : "could not settle the channel");
        state(cv.id, "idle");
      }
    }
  });
}
