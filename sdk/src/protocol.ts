/** WebSocket messages between the Tollstream SDK and the gateway. Amounts are decimal strings (i128). */
export type ClientMessage =
  | { type: "start"; channel: string; prompt: string; maxTokens?: number }
  | { type: "iou"; channel: string; amount: string; signature: string }
  | { type: "end" };

export type ServerMessage =
  | { type: "ready"; pricePerToken: string; creditWindow: number; tokensPerIou: number; baseline: string }
  | { type: "token"; index: number; text: string }
  /** Sign `amount` (cumulative) for `channel` and answer with an `iou`. */
  | { type: "iou_request"; amount: string; served: number }
  | { type: "iou_ok"; amount: string }
  | { type: "paused"; served: number; owed: string }
  | { type: "resumed" }
  | { type: "done"; served: number; owed: string }
  | { type: "closed"; amount: string; txHash: string }
  | { type: "error"; code: string; message: string };
