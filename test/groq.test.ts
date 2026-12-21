import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { buildGroqBody, groqProvider, GROQ_MAX_COMPLETION, GROQ_USER_PROMPT } from "../gateway/src/groq-model.js";
import { ModelError, mockProvider, type ModelProvider } from "../gateway/src/model.js";
import { modelFromEnv } from "../gateway/src/select-model.js";
import { buildGateway } from "../gateway/src/server.js";
import { CommitmentStore } from "../gateway/src/store.js";
import { streamCompletion } from "../sdk/src/client.js";
import { CHANNEL, FakeChain, commitmentKey, meterCfg } from "./helpers.js";

// Everything here talks to a local fake of the Groq SSE API. CI never calls the real Groq.
const KEY = "gsk_test_key_do_not_leak";
let servers: Server[] = [];
afterEach(async () => { await Promise.all(servers.map((s) => new Promise((r) => s.close(r)))); servers = []; });

type Handler = (req: IncomingMessage, res: ServerResponse, body: unknown) => void;
async function fake(handler: Handler): Promise<string> {
  const srv = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => { raw += d; });
    req.on("end", () => handler(req, res, raw ? JSON.parse(raw) : undefined));
  });
  servers.push(srv);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
}
const delta = (content: string, extra: Record<string, unknown> = {}): string => `data: ${JSON.stringify({ choices: [{ delta: { content, ...extra } }] })}\n\n`;
const sse = (res: ServerResponse): void => { res.writeHead(200, { "content-type": "text/event-stream" }); };
async function collect(p: ModelProvider, maxUnits = 300): Promise<string[]> {
  const out: string[] = [];
  for await (const t of p.stream({ prompt: "ignored", maxUnits })) out.push(t);
  return out;
}
const provider = (baseUrl: string, extra: object = {}) => groqProvider({ apiKey: KEY, model: "openai/gpt-oss-20b", baseUrl, ...extra });

describe("groq provider against a fake SSE server", () => {
  it("yields content deltas in order, one unit each, and skips empty ones", async () => {
    const url = await fake((_q, res) => {
      sse(res);
      res.write(delta("Hello")); res.write(delta(" ")); res.write(delta("")); res.write(delta("world"));
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
    expect(await collect(provider(url))).toEqual(["Hello", " ", "world"]);
  });

  it("does not stream or pay for separate reasoning text", async () => {
    const url = await fake((_q, res) => {
      sse(res);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { reasoning: "thinking hard" } }] })}\n\n`);
      res.write(delta("answer", { reasoning: "more thinking" }));
      res.write("data: [DONE]\n\n"); res.end();
    });
    expect(await collect(provider(url))).toEqual(["answer"]);
  });

  it("sends only accepted parameters, a fixed server-side prompt, the capped size and the bearer key", async () => {
    let seen: { headers: IncomingMessage["headers"]; body: Record<string, unknown> } | undefined;
    const url = await fake((q, res, body) => { seen = { headers: q.headers, body: body as Record<string, unknown> }; sse(res); res.end(delta("x") + "data: [DONE]\n\n"); });
    await collect(provider(url), 5000);
    const b = seen!.body;
    expect(seen!.headers["authorization"]).toBe(`Bearer ${KEY}`);
    for (const banned of ["logprobs", "top_logprobs", "logit_bias"]) expect(b).not.toHaveProperty(banned);
    expect(JSON.stringify(b)).not.toContain('"name"');
    expect(b["n"]).toBe(1);
    expect(b["stream"]).toBe(true);
    expect(b["temperature"] as number).toBeGreaterThan(0);
    expect(b["max_completion_tokens"]).toBe(GROQ_MAX_COMPLETION);
    expect(b["reasoning_effort"]).toBe("low");
    expect(b["include_reasoning"]).toBe(false);
    expect(JSON.stringify(b)).toContain(GROQ_USER_PROMPT);
    expect(JSON.stringify(b)).not.toContain("ignored"); // the client's prompt is never forwarded
  });

  it("does not send reasoning options to models that have none", () => {
    expect(buildGroqBody("some/other-model", 10)).not.toHaveProperty("reasoning_effort");
  });

  it("stops at maxUnits", async () => {
    const url = await fake((_q, res) => { sse(res); for (let i = 0; i < 50; i++) res.write(delta("w")); res.end("data: [DONE]\n\n"); });
    expect(await collect(provider(url), 7)).toHaveLength(7);
  });

  it("reports a rate limit (429) clearly and does not retry", async () => {
    let calls = 0;
    const url = await fake((_q, res) => { calls++; res.writeHead(429, { "retry-after": "12" }); res.end("{}"); });
    const err = await collect(provider(url)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ModelError);
    expect((err as ModelError).code).toBe("rate_limited");
    expect((err as ModelError).message).toContain("12");
    expect(calls).toBe(1);
  });

  it("maps auth, bad request and server errors without leaking the key", async () => {
    const url = await fake((_q, res) => { res.writeHead(400); res.end(`bad request for ${KEY}`); });
    const err = (await collect(provider(url)).catch((e: unknown) => e)) as ModelError;
    expect(err.code).toBe("model_rejected");
    expect(err.message).not.toContain(KEY);
    const url401 = await fake((_q, res) => { res.writeHead(401); res.end("{}"); });
    expect(((await collect(provider(url401)).catch((e: unknown) => e)) as ModelError).message).not.toContain(KEY);
    const url500 = await fake((_q, res) => { res.writeHead(503); res.end("{}"); });
    expect(((await collect(provider(url500)).catch((e: unknown) => e)) as ModelError).code).toBe("model_unavailable");
  });

  it("raises model_interrupted when the connection drops mid-stream, after yielding what arrived", async () => {
    const url = await fake((_q, res) => { sse(res); res.write(delta("one")); res.write(delta("two")); setTimeout(() => res.destroy(), 30); });
    const got: string[] = [];
    const err = await (async () => { for await (const t of provider(url).stream({ prompt: "", maxUnits: 100 })) got.push(t); })().catch((e: unknown) => e);
    expect(got).toEqual(["one", "two"]);
    expect((err as ModelError).code).toBe("model_interrupted");
  });

  it("raises model_interrupted when the stream ends without a finish marker", async () => {
    const url = await fake((_q, res) => { sse(res); res.write(delta("a")); res.end(); });
    expect(((await collect(provider(url)).catch((e: unknown) => e)) as ModelError).code).toBe("model_interrupted");
  });

  it("times out when no headers arrive, and when the stream goes silent", async () => {
    const silent = await fake(() => { /* never answers */ });
    expect(((await collect(provider(silent, { connectTimeoutMs: 80 })).catch((e: unknown) => e)) as ModelError).code).toBe("model_timeout");
    const stall = await fake((_q, res) => { sse(res); res.write(delta("a")); });
    expect(((await collect(provider(stall, { idleTimeoutMs: 80 })).catch((e: unknown) => e)) as ModelError).code).toBe("model_timeout");
  });
});

describe("model selection", () => {
  it("defaults to the mock and never needs a key", () => {
    expect(modelFromEnv({}).name).toBe("mock");
    expect(modelFromEnv({ MODEL_PROVIDER: "mock", GROQ_API_KEY: "" }).name).toBe("mock");
  });
  it("needs a key for groq, and rejects unknown providers", () => {
    expect(() => modelFromEnv({ MODEL_PROVIDER: "groq" })).toThrow(/GROQ_API_KEY/);
    expect(() => modelFromEnv({ MODEL_PROVIDER: "nope" })).toThrow(/mock.*groq/);
    expect(modelFromEnv({ MODEL_PROVIDER: "groq", GROQ_API_KEY: "k", GROQ_MODEL: "m/x" }).model).toBe("m/x");
  });
});

describe("gateway with a failing model", () => {
  it("settles for what was already served when the model drops mid-stream", async () => {
    const chain = new FakeChain();
    const store = new CommitmentStore(":memory:");
    const flaky: ModelProvider = {
      name: "groq",
      async *stream() {
        for (let i = 0; i < 40; i++) yield "w ";
        throw new ModelError("model_interrupted", "the connection to Groq dropped mid-stream");
      },
    };
    const app = await buildGateway({ chain, store, meter: meterCfg, tokensPerIou: 16, tokenDelayMs: 1, pauseTimeoutMs: 3000, model: flaky });
    await app.listen({ port: 0, host: "127.0.0.1" });
    const port = (app.server.address() as AddressInfo).port;
    const codes: string[] = [];
    const res = await streamCompletion({
      gatewayUrl: `ws://127.0.0.1:${port}/stream`, channelId: CHANNEL, commitmentKey, passphrase: meterCfg.passphrase, prompt: "hi",
      onMessage: (m) => { if (m.type === "error") codes.push(m.code); },
    });
    await app.close();
    expect(codes).toContain("model_interrupted");
    expect(res.served).toBe(40);
    expect(res.closed?.amount).toBe(4_000n); // 40 units x 100 (the test price)
    expect(chain.closes).toHaveLength(1);
  });

  it("keeps the mock as the default provider", async () => {
    expect(mockProvider().name).toBe("mock");
  });
});
