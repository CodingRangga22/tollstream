import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { FastifyInstance } from "fastify";
import type { ChatClientMessage, ChatServerMessage } from "../sdk/src/chat-protocol.js";
import { FakeBackend } from "../gateway/src/agent-port.js";
import { ChatStore } from "../gateway/src/chat-store.js";
import { CHAT_DEFAULTS, depositFromEnv, isLocalOrigin, type ChatConfig } from "../gateway/src/chat.js";
import type { ModelProvider, ModelRequest } from "../gateway/src/model.js";
import { mockProvider } from "../gateway/src/model.js";
import { buildGateway } from "../gateway/src/server.js";
import { CommitmentStore } from "../gateway/src/store.js";

let app: FastifyInstance | undefined;
const sockets: WebSocket[] = [];
afterEach(async () => {
  for (const s of sockets.splice(0)) s.terminate();
  await app?.close();
  app = undefined;
});

const PRICE = 100n;

async function boot(over: Partial<ChatConfig> = {}, model: ModelProvider = mockProvider()) {
  const backend = new FakeBackend();
  const store = new CommitmentStore(":memory:");
  const history = new ChatStore(":memory:");
  const chat: ChatConfig = {
    agent: backend, history, deposit: 1_000_000n, ratePerMin: 50, idleMs: 60_000, maxUnits: 40, contextMessages: 6,
    maxChars: 500, dailyLimit: 30_000_000n, chainLabel: "fake", ...over,
  };
  app = await buildGateway({
    chain: backend, store, model, chat, tokensPerIou: 16, tokenDelayMs: 0, pauseTimeoutMs: 1000,
    meter: { providerPublicKey: backend.provider.publicKey(), passphrase: backend.passphrase, pricePerToken: PRICE, creditWindow: 48 },
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { backend, store, history, http: `http://127.0.0.1:${port}`, ws: `ws://127.0.0.1:${port}/chat` };
}

class Client {
  readonly got: ChatServerMessage[] = [];
  private constructor(readonly ws: WebSocket) {
    ws.on("message", (d: Buffer) => this.got.push(JSON.parse(d.toString()) as ChatServerMessage));
    sockets.push(ws);
  }
  static async connect(url: string, origin?: string): Promise<Client> {
    const ws = new WebSocket(url, origin ? { headers: { origin } } : {});
    await new Promise<void>((res, rej) => { ws.once("open", () => res()); ws.once("error", rej); });
    return new Client(ws);
  }
  send(m: ChatClientMessage): void { this.ws.send(JSON.stringify(m)); }
  async until(pred: (m: ChatServerMessage) => boolean, from = 0, ms = 3000): Promise<ChatServerMessage> {
    const t0 = Date.now();
    for (;;) {
      const hit = this.got.slice(from).find(pred);
      if (hit) return hit;
      if (Date.now() - t0 > ms) throw new Error(`timeout; got ${JSON.stringify(this.got.map((g) => g.type))}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  of<T extends ChatServerMessage["type"]>(t: T) { return this.got.filter((m): m is Extract<ChatServerMessage, { type: T }> => m.type === t); }
}

describe("local chat: one channel per conversation (fake chain)", () => {
  it("opens one channel, keeps IOUs cumulative across messages and settles the highest on end", async () => {
    const { backend, store, ws } = await boot();
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "first question" });
    const first = await c.until((m) => m.type === "answer_done");
    expect(first.type === "answer_done" && first.units).toBe(40);
    const id = c.of("conversation")[0]!.id;
    const mark = c.got.length;
    c.send({ type: "send", conversationId: id, text: "second question" });
    await c.until((m) => m.type === "answer_done", mark);
    expect(backend.opened).toHaveLength(1);
    const amounts = c.of("iou").map((m) => BigInt(m.amount));
    expect(amounts.every((a, i) => i === 0 || a > amounts[i - 1]!)).toBe(true);
    expect(amounts.at(-1)).toBe(80n * PRICE);
    c.send({ type: "end", conversationId: id });
    const closed = await c.until((m) => m.type === "closed");
    expect(closed.type === "closed" && closed.amount).toBe((80n * PRICE).toString());
    expect(backend.closes).toEqual([{ channel: backend.opened[0]!.channelId, amount: 80n * PRICE }]);
    expect(store.get(backend.opened[0]!.channelId)?.closed).toBe(true);
  });

  it("settles by itself after the idle time", async () => {
    const { backend, ws } = await boot({ idleMs: 60 });
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "hello" });
    await c.until((m) => m.type === "answer_done");
    const closed = await c.until((m) => m.type === "closed");
    expect(closed.type === "closed" && closed.reason).toBe("idle");
    expect(backend.closes).toHaveLength(1);
  });

  it("settles when the tab (socket) goes away", async () => {
    const { backend, ws } = await boot();
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "hello" });
    await c.until((m) => m.type === "answer_done");
    c.ws.close();
    const t0 = Date.now();
    while (backend.closes.length === 0 && Date.now() - t0 < 2000) await new Promise((r) => setTimeout(r, 10));
    expect(backend.closes).toHaveLength(1);
  });

  it("limits messages per minute, message length and a settled chat", async () => {
    const { ws } = await boot({ ratePerMin: 2 });
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "x".repeat(501) });
    expect(await c.until((m) => m.type === "error")).toMatchObject({ code: "too_long" });
    c.send({ type: "send", text: "one" });
    await c.until((m) => m.type === "answer_done");
    const id = c.of("conversation")[0]!.id;
    c.send({ type: "send", conversationId: id, text: "two" });
    await c.until((m) => m.type === "answer_done" && c.of("answer_done").length === 2);
    const mark = c.got.length;
    c.send({ type: "send", conversationId: id, text: "three" });
    expect(await c.until((m) => m.type === "error", mark)).toMatchObject({ code: "rate_limited" });
  });

  it("refuses a message to a settled chat", async () => {
    const { ws } = await boot();
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "hi" });
    await c.until((m) => m.type === "answer_done");
    const id = c.of("conversation")[0]!.id;
    c.send({ type: "end", conversationId: id });
    await c.until((m) => m.type === "closed");
    const mark = c.got.length;
    c.send({ type: "send", conversationId: id, text: "again" });
    expect(await c.until((m) => m.type === "error", mark)).toMatchObject({ code: "chat_ended" });
  });

  it("sends the model only the last 6 messages", async () => {
    const seen: ModelRequest[] = [];
    const spy: ModelProvider = { name: "mock", async *stream(req) { seen.push(req); yield "ok "; } };
    const { ws } = await boot({}, spy);
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "m1" });
    await c.until((m) => m.type === "answer_done");
    const id = c.of("conversation")[0]!.id;
    for (let i = 2; i <= 5; i++) {
      c.send({ type: "send", conversationId: id, text: `m${i}` });
      await c.until((m) => m.type === "answer_done" && c.of("answer_done").length === i);
    }
    const last = seen.at(-1)!;
    expect(last.messages).toHaveLength(6);
    expect(last.messages?.at(-1)).toEqual({ role: "user", content: "m5" });
    expect(last.messages?.[0]).toEqual({ role: "assistant", content: "ok " });
  });

  it("stops at the channel deposit with a clear message instead of hanging", async () => {
    const { ws } = await boot({ deposit: 1_000n }); // 10 units at 100 per unit
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "hi" });
    expect(await c.until((m) => m.type === "error")).toMatchObject({ code: "deposit_used" });
    const done = await c.until((m) => m.type === "answer_done");
    expect(done.type === "answer_done" && done.units).toBe(10);
  });

  it("reports a refused open and creates no conversation", async () => {
    const { backend, ws, history } = await boot();
    backend.failOpen = "rejected by the smart account: spending limit exceeded (code 3221)";
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "hi" });
    expect(await c.until((m) => m.type === "error")).toMatchObject({ code: "open_failed" });
    expect(history.list()).toHaveLength(0);
  });

  it("stop ends the answer early and still pays for what was served", async () => {
    const slow: ModelProvider = { name: "mock", async *stream(req) { for (let i = 0; i < 200; i++) { if (req.signal?.aborted) return; await new Promise((r) => setTimeout(r, 5)); yield "w "; } } };
    const { ws, store, backend } = await boot({ maxUnits: 200 }, slow);
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "go" });
    const tok = await c.until((m) => m.type === "token" && m.index >= 5);
    c.send({ type: "stop", conversationId: tok.type === "token" ? tok.id : "" });
    const done = await c.until((m) => m.type === "answer_done");
    expect(done.type === "answer_done" && done.stopped).toBe(true);
    const units = done.type === "answer_done" ? done.units : 0;
    expect(units).toBeLessThan(200);
    expect(store.get(backend.opened[0]!.channelId)?.amount).toBe(BigInt(units) * PRICE);
  });
});

describe("local chat: history, deletion and origin rules", () => {
  it("lists, reads and deletes conversations; refuses to delete an open one", async () => {
    const { http, ws } = await boot();
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "What is a channel?" });
    await c.until((m) => m.type === "answer_done");
    const id = c.of("conversation")[0]!.id;
    const list = (await (await fetch(`${http}/conversations`)).json()) as { id: string; title: string; units: number; paidBase: string; active: boolean }[];
    expect(list[0]).toMatchObject({ id, title: "What is a channel?", units: 40, paidBase: "4000", active: true });
    expect((await fetch(`${http}/conversations/${id}`, { method: "DELETE" })).status).toBe(409);
    c.send({ type: "end", conversationId: id });
    await c.until((m) => m.type === "closed");
    const one = (await (await fetch(`${http}/conversations/${id}`)).json()) as { messages: { role: string; text: string }[]; conversation: { status: string; closeTx: string } };
    expect(one.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(one.conversation).toMatchObject({ status: "settled", closeTx: "fake-close-1" });
    expect((await fetch(`${http}/conversations/${id}`, { method: "DELETE" })).status).toBe(204);
    expect((await fetch(`${http}/conversations/${id}`)).status).toBe(404);
    expect(((await (await fetch(`${http}/conversations`)).json()) as unknown[]).length).toBe(0);
  });

  it("truncates the title to 30 characters and reports the daily total", async () => {
    const { http, ws } = await boot();
    const c = await Client.connect(ws);
    c.send({ type: "send", text: "a".repeat(80) });
    await c.until((m) => m.type === "conversation");
    expect(c.of("conversation")[0]!.title).toHaveLength(30);
    const st = (await (await fetch(`${http}/agent/status`)).json()) as { dailyOpened: string; dailyLimit: string; chain: string; provider: string };
    expect(st).toMatchObject({ dailyOpened: "1000000", dailyLimit: "30000000", chain: "fake", provider: "mock" });
  });

  it("answers only localhost origins, for HTTP and for the WebSocket", async () => {
    const { http, ws } = await boot();
    const ok = await fetch(`${http}/agent/status`, { headers: { origin: "http://localhost:5173" } });
    expect(ok.status).toBe(200);
    expect(ok.headers.get("access-control-allow-origin")).toBe("http://localhost:5173");
    const bad = await fetch(`${http}/agent/status`, { headers: { origin: "https://evil.example" } });
    expect(bad.status).toBe(403);
    expect(bad.headers.get("access-control-allow-origin")).toBeNull();
    expect((await fetch(`${http}/conversations`, { method: "OPTIONS", headers: { origin: "http://localhost:5173" } })).status).toBe(204);
    await expect(Client.connect(ws, "https://evil.example")).rejects.toThrow();
    await expect(Client.connect(ws, "http://localhost:5173")).resolves.toBeDefined();
  });

  it("recognises local origins and parses the deposit setting", () => {
    expect(isLocalOrigin("http://localhost:5173")).toBe(true);
    expect(isLocalOrigin("http://127.0.0.1:8787")).toBe(true);
    expect(isLocalOrigin("https://tollstream.ranswebthree.workers.dev")).toBe(false);
    expect(isLocalOrigin("http://localhost.evil.example")).toBe(false);
    expect(depositFromEnv(undefined)).toBe(CHAT_DEFAULTS.depositBase);
    expect(depositFromEnv("0.25")).toBe(2_500_000n);
    expect(() => depositFromEnv("1.5")).toThrow(/cap/);
    expect(() => depositFromEnv("abc")).toThrow();
  });
});
