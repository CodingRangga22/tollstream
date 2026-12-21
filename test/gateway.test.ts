import { afterEach, describe, expect, it } from "vitest";
import WebSocket from "ws";
import type { FastifyInstance } from "fastify";
import { buildGateway } from "../gateway/src/server.js";
import { CommitmentStore } from "../gateway/src/store.js";
import { streamCompletion } from "../sdk/src/client.js";
import type { ServerMessage } from "../sdk/src/protocol.js";
import { CHANNEL, FakeChain, channelInfo, commitmentKey, meterCfg } from "./helpers.js";

let app: FastifyInstance | undefined;
afterEach(async () => { await app?.close(); app = undefined; });

async function boot(chain = new FakeChain(), pauseTimeoutMs = 3000) {
  const store = new CommitmentStore(":memory:");
  app = await buildGateway({ chain, store, meter: meterCfg, tokensPerIou: 16, tokenDelayMs: 1, pauseTimeoutMs });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return { chain, store, url: `ws://127.0.0.1:${port}/stream` };
}

const opts = (url: string) => ({
  gatewayUrl: url, channelId: CHANNEL, commitmentKey, passphrase: meterCfg.passphrase, prompt: "hi",
});

describe("gateway end to end (fake chain)", () => {
  it("streams, collects IOUs and settles the highest one on close", async () => {
    const { chain, url } = await boot();
    const res = await streamCompletion({ ...opts(url), maxTokens: 100 });
    expect(res.served).toBe(100);
    expect(res.closed?.amount).toBe(10_000n);
    expect(chain.closes).toHaveLength(1);
    expect(chain.closes[0]?.amount).toBe(10_000n);
  });

  it("pauses when the client stops signing and resumes when it pays", async () => {
    const { url } = await boot();
    const events: string[] = [];
    let withheld = false;
    await streamCompletion({
      ...opts(url), maxTokens: 120,
      beforeSign: async (r) => {
        if (r.served >= 32 && !withheld) { withheld = true; await new Promise((x) => setTimeout(x, 2000)); }
      },
      onMessage: (m: ServerMessage) => { if (m.type === "paused" || m.type === "resumed") events.push(m.type); },
    });
    expect(events).toEqual(["paused", "resumed"]);
  });

  it("drops the stream if payment never arrives", async () => {
    const { url } = await boot(new FakeChain(), 200);
    await expect(
      streamCompletion({ ...opts(url), maxTokens: 200, beforeSign: () => Promise.resolve(false) }),
    ).rejects.toThrow(/payment_timeout/);
  });

  it("refuses a channel that pays a different provider", async () => {
    const { url } = await boot(new FakeChain(channelInfo({ to: "GAAAA" })));
    await expect(streamCompletion({ ...opts(url), maxTokens: 10 })).rejects.toThrow(/wrong_provider/);
  });

  it("refuses an unknown channel", async () => {
    const { url } = await boot(new FakeChain(null));
    await expect(streamCompletion({ ...opts(url), maxTokens: 10 })).rejects.toThrow(/channel_not_found/);
  });

  it("rejects a replayed lower commitment over the wire", async () => {
    const { url } = await boot();
    const ws = new WebSocket(url);
    const msgs: ServerMessage[] = [];
    ws.on("message", (d: Buffer) => msgs.push(JSON.parse(d.toString()) as ServerMessage));
    await new Promise((r) => ws.on("open", r));
    ws.send(JSON.stringify({ type: "start", channel: CHANNEL, prompt: "x", maxTokens: 400 }));
    await new Promise((r) => setTimeout(r, 100));
    const { signCommitment } = await import("../sdk/src/commitment.js");
    const iou = (a: bigint) => JSON.stringify({ type: "iou", channel: CHANNEL, amount: a.toString(), signature: signCommitment(commitmentKey, CHANNEL, a, meterCfg.passphrase).toString("hex") });
    ws.send(iou(1600n)); ws.send(iou(1600n)); ws.send(iou(800n));
    await new Promise((r) => setTimeout(r, 100));
    ws.close();
    const codes = msgs.filter((m) => m.type === "error").map((m) => (m as { code: string }).code);
    expect(msgs.filter((m) => m.type === "iou_ok")).toHaveLength(1);
    expect(codes).toEqual(["not_increasing", "not_increasing"]);
  });
});

describe("observer feed", () => {
  it("mirrors a session to a read-only observer, starting with a session header", async () => {
    const { url } = await boot();
    const seen: string[] = [];
    const obs = new WebSocket(url.replace("/stream", "/observe"));
    obs.on("message", (d: Buffer) => seen.push((JSON.parse(d.toString()) as { type: string }).type));
    await new Promise((r) => obs.once("open", r));
    await streamCompletion({ ...opts(url), maxTokens: 20 });
    await new Promise((r) => setTimeout(r, 100));
    obs.close();
    expect(seen[0]).toBe("session");
    expect(seen).toContain("token");
    expect(seen).toContain("closed");
  });
});
