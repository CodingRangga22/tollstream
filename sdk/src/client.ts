import { Keypair } from "@stellar/stellar-sdk";
import WebSocket from "ws";
import { TollstreamError } from "./chain.js";
import { signCommitment } from "./commitment.js";
import type { ClientMessage, ServerMessage } from "./protocol.js";

export interface StreamOptions {
  gatewayUrl: string;
  channelId: string;
  commitmentKey: Keypair;
  passphrase: string;
  prompt: string;
  maxTokens?: number;
  /** Called for every server message; useful for UIs and logs. */
  onMessage?: (m: ServerMessage) => void;
  /**
   * Called before the client signs a commitment. Delay or return false to withhold payment
   * (the gateway then pauses the stream once its credit window is used up).
   */
  beforeSign?: (req: { amount: bigint; served: number }) => Promise<boolean | void>;
}

export interface StreamResult {
  text: string;
  served: number;
  owed: bigint;
  closed?: { amount: bigint; txHash: string };
}

/** Streams a completion and signs a cumulative commitment whenever the gateway asks. */
export function streamCompletion(opts: StreamOptions): Promise<StreamResult> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(opts.gatewayUrl);
    const send = (m: ClientMessage): void => ws.send(JSON.stringify(m));
    let text = "";
    let served = 0;
    let owed = 0n;
    let queue: Promise<void> = Promise.resolve();

    ws.on("open", () => send({ type: "start", channel: opts.channelId, prompt: opts.prompt, maxTokens: opts.maxTokens }));
    ws.on("error", (e) => reject(new TollstreamError(`gateway connection failed: ${e.message}`)));
    ws.on("close", () => reject(new TollstreamError("gateway closed the connection before settlement")));
    ws.on("message", (raw: Buffer) => {
      const m = JSON.parse(raw.toString()) as ServerMessage;
      opts.onMessage?.(m);
      switch (m.type) {
        case "token":
          text += m.text;
          served = m.index;
          break;
        case "iou_request":
          queue = queue.then(async () => {
            const amount = BigInt(m.amount);
            if ((await opts.beforeSign?.({ amount, served: m.served })) === false) return;
            const sig = signCommitment(opts.commitmentKey, opts.channelId, amount, opts.passphrase);
            send({ type: "iou", channel: opts.channelId, amount: m.amount, signature: sig.toString("hex") });
          });
          break;
        case "done":
          owed = BigInt(m.owed);
          queue = queue.then(() => send({ type: "end" }));
          break;
        case "closed":
          ws.removeAllListeners("close");
          ws.close();
          resolve({ text, served, owed, closed: { amount: BigInt(m.amount), txHash: m.txHash } });
          break;
        case "error":
          // Rejected commitments are reported but do not end the session.
          if (m.code === "payment_timeout" || m.code === "channel_not_found" || m.code === "wrong_provider") {
            ws.removeAllListeners("close");
            ws.close();
            reject(new TollstreamError(`${m.code}: ${m.message}`));
          }
          break;
        default:
          break;
      }
    });
  });
}
