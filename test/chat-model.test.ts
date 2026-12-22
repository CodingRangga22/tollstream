import { describe, expect, it } from "vitest";
import {
  MAX_CHARS, badge, balanceTile, bannerLine, chatMode, clampInput, emptyChat, groupHistory, inChannel, isLocalHostname, parseConversations,
  isChatSession, recordingLength, recordingToActions, reduceChat, statusText, viewAt, windowLeft, type ChatView,
} from "../web/src/chat-model.js";
import type { AgentStatus, ChatServerMessage } from "../sdk/src/chat-protocol.js";
import type { Session } from "../web/src/replay.js";

const status: AgentStatus = { chat: true, provider: "mock", model: null, chain: "fake", deposit: "1000000", maxChars: 500, ratePerMin: 6, contextMessages: 6, maxUnits: 300, idleMs: 300000, pricePerToken: "200", creditWindow: 48, tokensPerIou: 16, dailyLimit: "30000000", dailyOpened: "0" };

describe("public vs local mode", () => {
  it("is local only on this machine and only when a gateway answered", () => {
    expect(chatMode("localhost", status)).toBe("local");
    expect(chatMode("127.0.0.1", status)).toBe("local");
    expect(chatMode("localhost", undefined)).toBe("public");
    expect(chatMode("tollstream.ranswebthree.workers.dev", status)).toBe("public");
    expect(isLocalHostname("localhost.evil.example")).toBe(false);
  });
  it("clamps input to 500 characters", () => {
    expect(clampInput("x".repeat(900))).toHaveLength(MAX_CHARS);
    expect(clampInput("short")).toBe("short");
  });
});

describe("history parser and grouping", () => {
  const day = 86_400_000;
  const noon = new Date(2026, 11, 21, 12, 0, 0).getTime();
  const row = (id: string, createdAt: number) => ({ id, title: id, createdAt, status: "settled", active: false, units: 300, paidBase: "60000", deposit: "1000000", openTx: "o", closeTx: "c", channel: "C" });

  it("drops malformed rows instead of throwing", () => {
    expect(parseConversations(null)).toEqual([]);
    expect(parseConversations([{ nope: 1 }, row("a", noon), "x", { id: 5 }])).toHaveLength(1);
    expect(parseConversations([{ id: "a", title: "t", createdAt: noon, units: "oops", paidBase: undefined }])[0]).toMatchObject({ units: 0, paidBase: 0, status: "open" });
  });
  it("groups into Today, Yesterday and Earlier, newest first, skipping empty groups", () => {
    const items = parseConversations([row("old", noon - 5 * day), row("y", noon - day), row("t2", noon - 3600_000), row("t1", noon - 60_000)]);
    const g = groupHistory(items, noon);
    expect(g.map((x) => x.label)).toEqual(["Today", "Yesterday", "Earlier"]);
    expect(g[0]!.items.map((i) => i.id)).toEqual(["t1", "t2"]);
    expect(groupHistory(parseConversations([row("t", noon)]), noon).map((x) => x.label)).toEqual(["Today"]);
  });
});

describe("chat reducer", () => {
  const msgs: ChatServerMessage[] = [
    { type: "conversation", id: "c", title: "hi", deposit: "1000000", pricePerToken: "200", creditWindow: 48, tokensPerIou: 16 },
    { type: "opened", id: "c", channel: "CH", txHash: "OPENTX" },
    { type: "token", id: "c", index: 1, text: "Hello " }, { type: "token", id: "c", index: 2, text: "world " },
  ];
  const run = (list: ChatServerMessage[], from: ChatView = emptyChat()) => list.reduce(reduceChat, reduceChat(from, { type: "user", text: "hi" }));

  it("streams chunks into one answer and counts units", () => {
    const v = run(msgs);
    expect(v.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(v.messages[1]).toMatchObject({ text: "Hello world ", units: 2, streaming: true });
    expect(v.meter).toMatchObject({ units: 2, openTx: "OPENTX", deposit: 1_000_000 });
    expect(statusText(v)).toBe("Streaming");
  });
  it("keeps IOUs cumulative across answers and shows the last three", () => {
    let v = run(msgs);
    v = reduceChat(v, { type: "answer_done", id: "c", units: 2, paidBase: "400", stopped: false });
    for (const [n, a] of [[1, 3200], [2, 6400], [3, 9600], [4, 12800]] as const) v = reduceChat(v, { type: "iou", id: "c", amount: String(a), units: n * 16, ious: n });
    expect(v.meter.last.map((i) => i.amount)).toEqual([6400, 9600, 12800]);
    expect(v.meter.signed).toBe(12800);
    expect(badge(v.messages[1]!)).toBe("2 tokens · 0.0000400 TUSD");
    // a second answer opens a new assistant message and keeps counting units
    v = reduceChat(reduceChat(v, { type: "user", text: "more" }), { type: "token", id: "c", index: 1, text: "Again " });
    expect(v.messages).toHaveLength(4);
    expect(v.meter.units).toBe(3);
  });
  it("reports opening, paused and settled with the wording of the spec", () => {
    expect(statusText(reduceChat(emptyChat(), { type: "status", id: null, state: "opening" }))).toBe("Opening channel…");
    expect(statusText(reduceChat(emptyChat(), { type: "paused", id: "c" }))).toBe("Paused: credit window full");
    const settled = reduceChat(run(msgs), { type: "closed", id: "c", amount: "400", txHash: "CLOSETX", reason: "ended" });
    expect(statusText(settled)).toBe("Settled");
    expect(inChannel(settled.meter)).toBe(0);
  });
  it("tracks the credit window and surfaces errors", () => {
    const v = run(msgs);
    expect(windowLeft(v.meter)).toBe(46);
    const e = reduceChat(v, { type: "error", id: "c", code: "rate_limited", message: "Groq rate limit reached" });
    expect(e.error).toBe("Groq rate limit reached");
    expect(reduceChat(e, { type: "clear_error" }).error).toBeNull();
  });
});

describe("recording as chat", () => {
  const s: Session = {
    channelId: "CHAN", openTx: "OPEN", closeTx: "CLOSE", recordedAt: "x", depositBaseUnits: "5000000", pricePerToken: "100", creditWindow: 4, tokensPerIou: 2,
    events: [
      { t: 10, type: "token", index: 1, text: "a " }, { t: 20, type: "token", index: 2, text: "b " }, { t: 21, type: "iou_request", amount: "200", served: 2 }, { t: 25, type: "iou_ok", amount: "200" },
      { t: 30, type: "token", index: 3, text: "c " }, { t: 31, type: "paused", served: 3, owed: "300" }, { t: 40, type: "resumed" }, { t: 50, type: "done", served: 3, owed: "300" }, { t: 60, type: "closed", amount: "300", txHash: "CLOSE" },
    ],
  };
  const timed = recordingToActions(s, "Explain pay-per-token payments.");
  it("replays to the same totals a live chat would show", () => {
    const end = viewAt(timed, recordingLength(timed));
    expect(end.status).toBe("settled");
    expect(end.messages[0]).toMatchObject({ role: "user", text: "Explain pay-per-token payments." });
    expect(end.messages[1]).toMatchObject({ text: "a b c ", units: 3, paidBase: 300 });
    expect(end.meter).toMatchObject({ units: 3, ious: 1, signed: 200, openTx: "OPEN", closeTx: "CLOSE", closedAmount: 300 });
  });
  it("is deterministic at any point in time, including paused", () => {
    expect(viewAt(timed, 31).status).toBe("paused");
    expect(viewAt(timed, 15).meter.units).toBe(1);
    expect(viewAt(timed, 15)).toEqual(viewAt(timed, 15));
  });
});

describe("meter tile after settlement and the banner line", () => {
  const m = { ...emptyChat().meter, deposit: 5_000_000, price: 100, units: 300, signed: 300 };
  it("shows what is in the channel while open and what was refunded once settled", () => {
    expect(balanceTile({ ...m, signed: 200 })).toEqual({ label: "TUSD in channel", base: 4_999_800 });
    expect(balanceTile({ ...m, closedAmount: 60_000 })).toEqual({ label: "TUSD refunded", base: 4_940_000 });
    expect(balanceTile(emptyChat().meter)).toEqual({ label: "TUSD in channel", base: 0 });
  });
  it("names the model behind the selected source", () => {
    expect(bannerLine({ kind: "recording", provider: "mock" })).toBe("Testnet · unaudited · test dollar · no real funds · Mock model, no real LLM");
    expect(bannerLine({ kind: "recording", provider: "groq", model: "openai/gpt-oss-20b" })).toContain("Real model (Groq), recorded session, not live");
    expect(bannerLine({ kind: "local", provider: "groq", model: "openai/gpt-oss-20b", chain: "testnet" })).toContain("Real model (Groq: openai/gpt-oss-20b), live");
    expect(bannerLine({ kind: "local", provider: "mock", model: null, chain: "fake" })).toContain("Mock model, no real LLM · simulated chain");
  });
});

describe("recorded chat (several messages, one channel)", () => {
  const chat = {
    kind: "chat" as const, channelId: "CHAN", openTx: "OPEN", closeTx: "CLOSE", recordedAt: "x", depositBaseUnits: "1000000", pricePerToken: "200", creditWindow: 48, tokensPerIou: 2,
    messages: [{ role: "user" as const, text: "first question", t: 0 }, { role: "assistant" as const, text: "a b ", units: 2 }, { role: "user" as const, text: "second question", t: 100 }, { role: "assistant" as const, text: "c ", units: 1 }],
    events: [
      { t: 10, type: "token" as const, index: 1, text: "a " }, { t: 20, type: "token" as const, index: 2, text: "b " }, { t: 21, type: "iou_request" as const, amount: "400", served: 2 }, { t: 22, type: "iou_ok" as const, amount: "400" }, { t: 30, type: "done" as const, served: 2, owed: "400" },
      { t: 110, type: "token" as const, index: 3, text: "c " }, { t: 111, type: "iou_request" as const, amount: "600", served: 3 }, { t: 112, type: "iou_ok" as const, amount: "600" }, { t: 120, type: "done" as const, served: 3, owed: "600" },
      { t: 200, type: "closed" as const, amount: "600", txHash: "CLOSE" },
    ],
  };
  const timed = recordingToActions(chat, "ignored");
  it("is recognised and shows two questions, two answers and cumulative totals", () => {
    expect(isChatSession(chat)).toBe(true);
    const end = viewAt(timed, recordingLength(timed));
    expect(end.messages.map((m) => m.role)).toEqual(["user", "assistant", "user", "assistant"]);
    expect(end.messages[1]).toMatchObject({ text: "a b ", units: 2, paidBase: 400 });
    expect(end.messages[3]).toMatchObject({ text: "c ", units: 1, paidBase: 200 });
    expect(end.meter).toMatchObject({ units: 3, ious: 2, signed: 600, closedAmount: 600 });
    expect(end.status).toBe("settled");
  });
  it("places the second question before the answer it triggers, and keeps one open transaction", () => {
    const mid = viewAt(timed, 105);
    expect(mid.messages.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(timed.filter((x) => x.action.type === "opened")).toHaveLength(1);
    expect(timed.map((x) => x.t)).toEqual([...timed.map((x) => x.t)].sort((a, b) => a - b));
  });
});
