/** WebSocket messages of the local chat (`/chat` on the gateway, localhost only). Amounts are decimal strings. */
export type ChatClientMessage =
  | { type: "send"; conversationId?: string; text: string }
  | { type: "stop"; conversationId: string }
  | { type: "end"; conversationId: string };

export type ChatState = "opening" | "streaming" | "idle" | "settling" | "settled";

export type ChatServerMessage =
  /** A conversation exists (sent once its channel is open). */
  | { type: "conversation"; id: string; title: string; deposit: string; pricePerToken: string; creditWindow: number; tokensPerIou: number }
  | { type: "status"; id: string | null; state: ChatState }
  | { type: "opened"; id: string; channel: string; txHash: string }
  | { type: "token"; id: string; index: number; text: string }
  | { type: "iou"; id: string; amount: string; units: number; ious: number }
  | { type: "paused"; id: string }
  | { type: "answer_done"; id: string; units: number; paidBase: string; stopped: boolean }
  | { type: "closed"; id: string; amount: string; txHash: string | null; reason: "ended" | "idle" | "disconnected" }
  | { type: "error"; id: string | null; code: string; message: string };

/** What `GET /agent/status` returns: what the local gateway can do and the limits it enforces. */
export interface AgentStatus {
  chat: true;
  provider: "mock" | "groq";
  model: string | null;
  chain: "testnet" | "fake";
  deposit: string;
  maxChars: number;
  ratePerMin: number;
  contextMessages: number;
  maxUnits: number;
  idleMs: number;
  pricePerToken: string;
  creditWindow: number;
  tokensPerIou: number;
  dailyLimit: string;
  /** Sum of deposits this gateway opened in the last 24 h (an estimate of what the policy has counted). */
  dailyOpened: string;
}

export interface ConversationSummary {
  id: string;
  title: string;
  createdAt: number;
  status: "open" | "settled";
  active: boolean;
  units: number;
  paidBase: string;
  deposit: string;
  openTx: string | null;
  closeTx: string | null;
  channel: string | null;
}
