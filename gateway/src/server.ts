import websocket from "@fastify/websocket";
import Fastify, { type FastifyInstance } from "fastify";
import type { WebSocket } from "ws";
import type { ClientMessage, ServerMessage } from "../../sdk/src/protocol.js";
import { ModelError, mockProvider, type ModelProvider } from "./model.js";
import { Meter, Rejection, checkChannel, type MeterConfig } from "./meter.js";
import type { ChainPort } from "./ports.js";
import type { CommitmentStore } from "./store.js";
import { registerChat, type ChatConfig } from "./chat.js";

export interface GatewayDeps {
  chain: ChainPort;
  store: CommitmentStore;
  meter: MeterConfig;
  /** Ask the client for a commitment every N tokens. */
  tokensPerIou: number;
  /** Delay between tokens, ms (keeps the demo watchable). */
  tokenDelayMs: number;
  /** How long to wait for a commitment while paused before dropping the session. */
  pauseTimeoutMs: number;
  /** Where the answer text comes from. Defaults to the mock. */
  model?: ModelProvider;
  /** Local chat (localhost only). Off unless given. */
  chat?: ChatConfig;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function parse(raw: string): ClientMessage | undefined {
  try {
    const m = JSON.parse(raw) as { type?: unknown };
    return typeof m.type === "string" ? (m as ClientMessage) : undefined;
  } catch {
    return undefined;
  }
}

/** Read-only feed for the web app: every server message of every session, plus a `session` header. */
export type ObserverMessage = ServerMessage | { type: "session"; channel: string; deposit: string };

export async function buildGateway(deps: GatewayDeps): Promise<FastifyInstance> {
  const app = Fastify();
  await app.register(websocket);
  const model = deps.model ?? mockProvider();
  const observers = new Set<WebSocket>();
  const broadcast = (m: ObserverMessage): void => {
    const raw = JSON.stringify(m);
    for (const o of observers) if (o.readyState === o.OPEN) o.send(raw);
  };

  // Observers can only listen: they carry no keys and anything they send is ignored.
  app.get("/observe", { websocket: true }, (socket: WebSocket) => {
    observers.add(socket);
    socket.on("close", () => observers.delete(socket));
  });

  if (deps.chat) registerChat(app, { chat: deps.chat, chain: deps.chain, store: deps.store, meter: deps.meter, model, tokensPerIou: deps.tokensPerIou, tokenDelayMs: deps.tokenDelayMs });

  app.get("/health", async () => ({ ok: true, provider: deps.meter.providerPublicKey, pricePerToken: deps.meter.pricePerToken.toString() }));

  app.get("/stream", { websocket: true }, (socket: WebSocket) => {
    const send = (m: ServerMessage): void => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(m));
      broadcast(m);
    };
    let meter: Meter | undefined;
    let channelId = "";
    let wake: (() => void) | undefined;
    let ended: (() => void) | undefined;
    let closing = false;

    const fail = (code: string, message: string): void => send({ type: "error", code, message });

    socket.on("message", (data: Buffer) => {
      const msg = parse(data.toString());
      if (!msg) return fail("bad_message", "expected JSON with a type field");
      if (msg.type === "start") void run(msg).catch((e: unknown) => fail("internal", e instanceof Error ? e.message : "error"));
      else if (msg.type === "iou") onIou(msg);
      else if (msg.type === "end") ended?.();
    });

    function onIou(msg: Extract<ClientMessage, { type: "iou" }>): void {
      if (!meter) return fail("no_session", "send start first");
      try {
        meter.accept(msg.channel, BigInt(msg.amount), msg.signature);
        send({ type: "iou_ok", amount: msg.amount });
        wake?.();
      } catch (e) {
        if (e instanceof Rejection) fail(e.code, e.message);
        else fail("bad_iou", "could not read commitment");
      }
    }

    async function run(msg: Extract<ClientMessage, { type: "start" }>): Promise<void> {
      let deposit = 0n;
      try {
        const info = checkChannel(await deps.chain.getChannel(msg.channel), deps.meter);
        deposit = info.deposited;
        channelId = msg.channel;
        meter = new Meter(channelId, info, deps.store, deps.meter);
      } catch (e) {
        if (e instanceof Rejection) return fail(e.code, e.message);
        throw e;
      }
      const m = meter;
      broadcast({ type: "session", channel: channelId, deposit: deposit.toString() });
      send({
        type: "ready",
        pricePerToken: deps.meter.pricePerToken.toString(),
        creditWindow: deps.meter.creditWindow,
        tokensPerIou: deps.tokensPerIou,
        baseline: (deps.store.get(channelId)?.amount ?? 0n).toString(),
      });

      const upstream = new AbortController();
      socket.once("close", () => upstream.abort());
      try {
      for await (const text of model.stream({ prompt: msg.prompt, maxUnits: Math.min(msg.maxTokens ?? 300, 5000), signal: upstream.signal })) {
        if (socket.readyState !== socket.OPEN) return;
        let wasPaused = false;
        while (!m.canServe()) {
          if (!wasPaused) send({ type: "paused", served: m.servedTokens, owed: m.owed.toString() });
          wasPaused = true;
          const paid = await new Promise<boolean>((resolve) => {
            const timer = setTimeout(() => resolve(false), deps.pauseTimeoutMs);
            wake = () => { clearTimeout(timer); resolve(true); };
          });
          wake = undefined;
          if (!paid) return fail("payment_timeout", "stream stopped: no valid commitment arrived in time");
        }
        if (wasPaused) send({ type: "resumed" });
        m.recordServed();
        send({ type: "token", index: m.servedTokens, text });
        if (m.servedTokens % deps.tokensPerIou === 0) {
          send({ type: "iou_request", amount: m.owed.toString(), served: m.servedTokens });
        }
        await sleep(deps.tokenDelayMs);
      }
      } catch (e) {
        if (!(e instanceof ModelError)) throw e;
        // The model failed mid-stream: tell the client, then settle for what was already served. Nothing hangs.
        fail(e.code, e.message);
      } finally {
        upstream.abort();
      }
      send({ type: "iou_request", amount: m.owed.toString(), served: m.servedTokens });
      send({ type: "done", served: m.servedTokens, owed: m.owed.toString() });
      await new Promise<void>((resolve) => {
        ended = resolve;
        setTimeout(resolve, deps.pauseTimeoutMs);
      });
      await settle();
    }

    async function settle(): Promise<void> {
      if (closing) return;
      closing = true;
      const stored = deps.store.get(channelId);
      if (!stored || stored.closed) return fail("nothing_to_settle", "no commitment stored for this channel");
      const txHash = await deps.chain.close(channelId, stored.amount, Buffer.from(stored.signature, "hex"));
      deps.store.markClosed(channelId);
      send({ type: "closed", amount: stored.amount.toString(), txHash });
    }
  });

  return app;
}
