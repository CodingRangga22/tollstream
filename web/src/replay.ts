/**
 * Pure meter state, shared by replay (recorded testnet session) and live (local gateway feed).
 * No DOM, no timers: the same events always give the same state.
 */
export type MeterEvent =
  | { type: "token"; index: number; text: string }
  | { type: "iou_request"; amount: string; served: number }
  | { type: "iou_ok"; amount: string }
  | { type: "client_withhold"; served: number; forMs: number }
  | { type: "paused"; served: number; owed: string }
  | { type: "resumed" }
  | { type: "done"; served: number; owed: string }
  | { type: "closed"; amount: string; txHash: string };

export type RecordedEvent = MeterEvent & { t: number };

export interface Session {
  channelId: string;
  openTx: string;
  closeTx: string;
  recordedAt: string;
  depositBaseUnits: string;
  pricePerToken: string;
  creditWindow: number;
  tokensPerIou: number;
  events: RecordedEvent[];
}

export interface MeterState {
  deposit: number;
  price: number;
  creditWindow: number;
  tokensPerIou: number;
  text: string;
  served: number;
  /** Number of IOUs the gateway has accepted. */
  ious: number;
  /** Highest accepted cumulative amount, base units. */
  signed: number;
  /** The agent is deliberately not signing (recorded demo of a stalled payer). */
  withholding: boolean;
  paused: boolean;
  done: boolean;
  closed: { amount: number; txHash: string } | undefined;
}

export const TOKEN_UNITS = 10_000_000;

export function initialState(s: Pick<Session, "depositBaseUnits" | "pricePerToken" | "creditWindow" | "tokensPerIou">): MeterState {
  return {
    deposit: Number(s.depositBaseUnits), price: Number(s.pricePerToken), creditWindow: s.creditWindow,
    tokensPerIou: s.tokensPerIou, text: "", served: 0, ious: 0, signed: 0,
    withholding: false, paused: false, done: false, closed: undefined,
  };
}

export function apply(st: MeterState, ev: MeterEvent): MeterState {
  switch (ev.type) {
    case "token": return { ...st, served: ev.index, text: st.text + ev.text, paused: false, done: false };
    case "iou_request": return st;
    case "iou_ok": return { ...st, ious: st.ious + 1, signed: Number(ev.amount), withholding: false };
    case "client_withhold": return { ...st, withholding: true };
    case "paused": return { ...st, paused: true };
    case "resumed": return { ...st, paused: false, withholding: false };
    case "done": return { ...st, done: true };
    case "closed": return { ...st, closed: { amount: Number(ev.amount), txHash: ev.txHash } };
  }
}

/** State after every event recorded at or before `t` ms. */
export function stateAt(s: Session, t: number): MeterState {
  let st = initialState(s);
  for (const ev of s.events) {
    if (ev.t > t) break;
    st = apply(st, ev);
  }
  return st;
}

export const sessionLength = (s: Session): number => s.events.at(-1)?.t ?? 0;

/** Tokens served that no accepted IOU covers yet. */
export const unpaidTokens = (st: MeterState): number => Math.max(0, st.served - Math.floor(st.signed / st.price));
export const windowLeft = (st: MeterState): number => Math.max(0, st.creditWindow - unpaidTokens(st));
/** Owed for what was served, base units. */
export const owed = (st: MeterState): number => st.served * st.price;
/** Still locked in the channel: deposit minus what the provider already holds a signed claim on. */
export const channelBalance = (st: MeterState): number => (st.closed ? 0 : st.deposit - st.signed);
export const refund = (st: MeterState): number => (st.closed ? st.deposit - st.closed.amount : 0);
export const tusd = (baseUnits: number): string => (baseUnits / TOKEN_UNITS).toFixed(7);

export interface IouLine { n: number; t: number; served: number; amount: number }

/** Accepted IOUs up to `t`, with the token count at which each was requested. */
export function iouLog(s: Session, t: number): IouLine[] {
  const out: IouLine[] = [];
  let served = 0;
  for (const ev of s.events) {
    if (ev.t > t) break;
    if (ev.type === "iou_request") served = ev.served;
    else if (ev.type === "iou_ok") out.push({ n: out.length + 1, t: ev.t, served, amount: Number(ev.amount) });
  }
  return out;
}
