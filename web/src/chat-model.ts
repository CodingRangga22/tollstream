/**
 * Pure logic of the Agent view: no DOM, no timers, no network. The same reducer drives a live chat (events from
 * the local gateway) and the replay of a recorded session, so both look and count the same.
 */
import type { AgentStatus, ChatServerMessage, ChatState, ConversationSummary } from "../../sdk/src/chat-protocol.js";
import type { Session } from "./replay.js";

export const MAX_CHARS = 500;
export const GATEWAY_HTTP = "http://localhost:8787";
export const GATEWAY_WS = "ws://localhost:8787/chat";
export const PUBLIC_NOTICE = "Live chat needs a local gateway. Run pnpm dev:agent. This page replays recorded sessions.";
export const TOKEN_UNITS = 10_000_000;
export const tusd = (base: number | string | bigint): string => (Number(base) / TOKEN_UNITS).toFixed(7);

/** Only a page served from this machine may look for a gateway: the public site never makes that request. */
export const isLocalHostname = (h: string): boolean => h === "localhost" || h === "127.0.0.1" || h === "[::1]" || h === "::1";
export type ChatMode = "local" | "public";
export const chatMode = (hostname: string, status: AgentStatus | undefined): ChatMode =>
  isLocalHostname(hostname) && status?.chat === true ? "local" : "public";

export const clampInput = (s: string): string => (s.length > MAX_CHARS ? s.slice(0, MAX_CHARS) : s);

/* ---------- history ---------- */

export interface HistoryItem {
  id: string; title: string; createdAt: number; units: number; paidBase: number; deposit: number;
  status: "open" | "settled"; active: boolean; openTx: string | null; closeTx: string | null;
}

/** Reads the gateway's conversation list defensively: anything malformed is dropped, never thrown on. */
export function parseConversations(raw: unknown): HistoryItem[] {
  if (!Array.isArray(raw)) return [];
  const out: HistoryItem[] = [];
  for (const r of raw as Partial<ConversationSummary>[]) {
    if (!r || typeof r.id !== "string" || typeof r.title !== "string" || typeof r.createdAt !== "number") continue;
    out.push({
      id: r.id, title: r.title, createdAt: r.createdAt, units: Number(r.units ?? 0) || 0, paidBase: Number(r.paidBase ?? 0) || 0, deposit: Number(r.deposit ?? 0) || 0,
      status: r.status === "settled" ? "settled" : "open", active: r.active === true,
      openTx: typeof r.openTx === "string" ? r.openTx : null, closeTx: typeof r.closeTx === "string" ? r.closeTx : null,
    });
  }
  return out.sort((a, b) => b.createdAt - a.createdAt);
}

export type Group = "Today" | "Yesterday" | "Earlier";
const startOfDay = (t: number): number => { const d = new Date(t); d.setHours(0, 0, 0, 0); return d.getTime(); };

export function groupHistory(items: HistoryItem[], now: number): { label: Group; items: HistoryItem[] }[] {
  const today = startOfDay(now);
  const yesterday = startOfDay(today - 1);
  const groups: Record<Group, HistoryItem[]> = { Today: [], Yesterday: [], Earlier: [] };
  for (const it of items) groups[it.createdAt >= today ? "Today" : it.createdAt >= yesterday ? "Yesterday" : "Earlier"].push(it);
  return (["Today", "Yesterday", "Earlier"] as const).filter((g) => groups[g].length > 0).map((label) => ({ label, items: groups[label] }));
}

/* ---------- chat state ---------- */

export type Status = ChatState | "paused" | "ready";

export interface Message { role: "user" | "assistant"; text: string; units: number; paidBase: number; streaming: boolean; stopped: boolean }
export interface Iou { amount: number; units: number }
export interface MeterView {
  deposit: number; price: number; creditWindow: number; tokensPerIou: number;
  units: number; ious: number; signed: number; last: Iou[];
  openTx: string | null; closeTx: string | null; closedAmount: number | undefined;
}
export interface ChatView {
  id: string | null; title: string; messages: Message[]; meter: MeterView; status: Status; error: string | null;
}

export const emptyMeter = (): MeterView => ({
  deposit: 0, price: 0, creditWindow: 48, tokensPerIou: 16, units: 0, ious: 0, signed: 0, last: [],
  openTx: null, closeTx: null, closedAmount: undefined,
});
export const emptyChat = (): ChatView => ({ id: null, title: "New chat", messages: [], meter: emptyMeter(), status: "ready", error: null });

export type ChatAction = ChatServerMessage | { type: "user"; text: string } | { type: "clear_error" };

const lastAssistant = (s: ChatView): Message | undefined => { const m = s.messages.at(-1); return m?.role === "assistant" ? m : undefined; };
const withLast = (s: ChatView, f: (m: Message) => Message): Message[] => s.messages.map((m, i) => (i === s.messages.length - 1 ? f(m) : m));

export function reduceChat(s: ChatView, a: ChatAction): ChatView {
  switch (a.type) {
    case "clear_error": return { ...s, error: null };
    case "user": return { ...s, error: null, messages: [...s.messages, { role: "user", text: a.text, units: 0, paidBase: 0, streaming: false, stopped: false }] };
    case "conversation":
      return { ...s, id: a.id, title: a.title, meter: { ...s.meter, deposit: Number(a.deposit), price: Number(a.pricePerToken), creditWindow: a.creditWindow, tokensPerIou: a.tokensPerIou } };
    case "opened": return { ...s, meter: { ...s.meter, openTx: a.txHash } };
    case "status": return { ...s, status: a.state };
    case "token": {
      const cur = lastAssistant(s);
      const messages = cur?.streaming
        ? withLast(s, (m) => ({ ...m, text: m.text + a.text, units: m.units + 1, paidBase: (m.units + 1) * s.meter.price }))
        : [...s.messages, { role: "assistant" as const, text: a.text, units: 1, paidBase: s.meter.price, streaming: true, stopped: false }];
      return { ...s, status: "streaming", messages, meter: { ...s.meter, units: s.meter.units + 1 } };
    }
    case "iou":
      return { ...s, meter: { ...s.meter, ious: a.ious, signed: Number(a.amount), last: [...s.meter.last, { amount: Number(a.amount), units: a.units }].slice(-3) } };
    case "paused": return { ...s, status: "paused" };
    case "answer_done": {
      const cur = lastAssistant(s);
      if (!cur) return { ...s, status: "idle" };
      return { ...s, status: "idle", messages: withLast(s, (m) => ({ ...m, streaming: false, stopped: a.stopped, units: a.units, paidBase: Number(a.paidBase) })) };
    }
    case "closed": return { ...s, status: "settled", meter: { ...s.meter, closeTx: a.txHash, closedAmount: Number(a.amount) } };
    case "error": return { ...s, error: a.message };
  }
}

/** Human status line, as the spec words it. */
export function statusText(s: ChatView): string {
  switch (s.status) {
    case "opening": return "Opening channel…";
    case "streaming": return "Streaming";
    case "paused": return "Paused: credit window full";
    case "settling": return "Settling…";
    case "settled": return "Settled";
    case "idle": return "Ready for the next message";
    case "ready": return "Ready";
  }
}

export const unpaid = (m: MeterView): number => (m.price ? Math.max(0, m.units - Math.floor(m.signed / m.price)) : 0);
export const windowLeft = (m: MeterView): number => Math.max(0, m.creditWindow - unpaid(m));
export const inChannel = (m: MeterView): number => (m.closedAmount !== undefined ? 0 : m.deposit - m.signed);
/** Fourth meter tile: what is still locked in the channel, or, once settled, what went back to the payer. */
export function balanceTile(m: MeterView): { label: string; base: number } {
  return m.closedAmount !== undefined
    ? { label: "TUSD refunded", base: Math.max(0, m.deposit - m.closedAmount) }
    : { label: "TUSD in channel", base: m.deposit ? inChannel(m) : 0 };
}

export type BannerSource =
  | { kind: "recording"; provider: "mock" | "groq"; model?: string }
  | { kind: "local"; provider: "mock" | "groq"; model: string | null; chain: "testnet" | "fake" };

/** The permanent line under the input: the testnet warning plus which model is behind the answers. */
export function bannerLine(src: BannerSource): string {
  const warn = "Testnet · unaudited · test dollar · no real funds";
  let model: string;
  if (src.kind === "recording") model = src.provider === "groq" ? "Real model (Groq), recorded session, not live" : "Mock model, no real LLM";
  else model = src.provider === "groq" ? `Real model (Groq${src.model ? `: ${src.model}` : ""}), live` : "Mock model, no real LLM";
  if (src.kind === "local" && src.chain === "fake") model += " · simulated chain";
  return `${warn} · ${model}`;
}

/** Badge under an answer: "N tokens · X TUSD". */
export const badge = (m: Message): string => `${m.units} tokens · ${tusd(m.paidBase)} TUSD`;

/* ---------- recordings ---------- */

export interface Timed { t: number; action: ChatAction }

export interface RecordedMessage { role: "user" | "assistant"; text: string; t?: number; units?: number }
/** A recorded chat: several messages in one channel. `messages[].t` is when each user message was sent (ms). */
export type ChatSession = Session & { kind: "chat"; messages: RecordedMessage[] };
export const isChatSession = (s: Session): s is ChatSession => (s as { kind?: string }).kind === "chat" && Array.isArray((s as { messages?: unknown }).messages);

function chatSessionToActions(s: ChatSession): Timed[] {
  const users = s.messages.filter((m) => m.role === "user");
  const first = users[0]?.text ?? "Chat";
  const price = Number(s.pricePerToken);
  const out: Timed[] = [
    { t: 0, action: { type: "conversation", id: s.channelId, title: first.slice(0, 30), deposit: s.depositBaseUnits, pricePerToken: s.pricePerToken, creditWindow: s.creditWindow, tokensPerIou: s.tokensPerIou } },
    { t: 0, action: { type: "opened", id: s.channelId, channel: s.channelId, txHash: s.openTx } },
    ...users.map((u): Timed => ({ t: u.t ?? 0, action: { type: "user", text: u.text } })),
  ];
  let served = 0, ious = 0, answerStart = 0, units = 0;
  for (const ev of s.events) {
    switch (ev.type) {
      case "token": units += 1; out.push({ t: ev.t, action: { type: "token", id: s.channelId, index: units - answerStart, text: ev.text } }); break;
      case "iou_request": served = ev.served; break;
      case "iou_ok": ious += 1; out.push({ t: ev.t, action: { type: "iou", id: s.channelId, amount: ev.amount, units: served, ious } }); break;
      case "paused": out.push({ t: ev.t, action: { type: "paused", id: s.channelId } }); break;
      case "resumed": out.push({ t: ev.t, action: { type: "status", id: s.channelId, state: "streaming" } }); break;
      case "done": out.push({ t: ev.t, action: { type: "answer_done", id: s.channelId, units: units - answerStart, paidBase: String((units - answerStart) * price), stopped: false } }); answerStart = units; break;
      case "closed": out.push({ t: ev.t, action: { type: "closed", id: s.channelId, amount: ev.amount, txHash: ev.txHash, reason: "ended" } }); break;
      case "client_withhold": break;
    }
  }
  // Stable sort: at equal times the user message comes before the answer it triggers.
  return out.map((x, i) => ({ x, i })).sort((a, b) => a.x.t - b.x.t || a.i - b.i).map((e) => e.x);
}

/** A recorded session as timed chat actions: the same reducer renders it. `userText` is the prompt that was sent. */
export function recordingToActions(s: Session, userText: string): Timed[] {
  if (isChatSession(s)) return chatSessionToActions(s);
  const out: Timed[] = [
    { t: 0, action: { type: "user", text: userText } },
    { t: 0, action: { type: "conversation", id: s.channelId, title: userText.slice(0, 30), deposit: s.depositBaseUnits, pricePerToken: s.pricePerToken, creditWindow: s.creditWindow, tokensPerIou: s.tokensPerIou } },
    { t: 0, action: { type: "opened", id: s.channelId, channel: s.channelId, txHash: s.openTx } },
  ];
  let served = 0;
  let ious = 0;
  let units = 0;
  for (const ev of s.events) {
    switch (ev.type) {
      case "token": units += 1; out.push({ t: ev.t, action: { type: "token", id: s.channelId, index: ev.index, text: ev.text } }); break;
      case "iou_request": served = ev.served; break;
      case "iou_ok": ious += 1; out.push({ t: ev.t, action: { type: "iou", id: s.channelId, amount: ev.amount, units: served, ious } }); break;
      case "paused": out.push({ t: ev.t, action: { type: "paused", id: s.channelId } }); break;
      case "resumed": out.push({ t: ev.t, action: { type: "status", id: s.channelId, state: "streaming" } }); break;
      case "done": out.push({ t: ev.t, action: { type: "answer_done", id: s.channelId, units, paidBase: String(units * Number(s.pricePerToken)), stopped: false } }); break;
      case "closed": out.push({ t: ev.t, action: { type: "closed", id: s.channelId, amount: ev.amount, txHash: ev.txHash, reason: "ended" } }); break;
      case "client_withhold": break;
    }
  }
  return out;
}

export function viewAt(timed: Timed[], t: number): ChatView {
  let v = emptyChat();
  for (const x of timed) { if (x.t > t) break; v = reduceChat(v, x.action); }
  return v;
}
export const recordingLength = (timed: Timed[]): number => timed.at(-1)?.t ?? 0;
