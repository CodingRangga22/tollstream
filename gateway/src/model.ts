import { mockModel } from "./mock-model.js";

/** Each answer of a conversation starts further into the canned script, so consecutive answers differ. */
const mockSkip = (req: ModelRequest): number => (req.messages?.filter((m) => m.role === "assistant").length ?? 0) * 97;

/**
 * What the gateway meters and sells. One "unit" is one text chunk (a stream delta) produced by the model:
 * it is NOT a tokenizer token. The price (PRICE_PER_TOKEN base units) applies to each unit.
 */
export interface ChatTurn { role: "user" | "assistant"; content: string }

export interface ModelRequest {
  /** Client prompt. Real-model providers ignore it: their prompt is fixed on the server. */
  prompt: string;
  /**
   * Conversation turns. Only the local chat service sets this (it listens on localhost only). When absent,
   * a real-model provider sends its fixed prompt, so the public /stream endpoint never forwards client text.
   */
  messages?: ChatTurn[];
  /** Hard cap on units for this session. */
  maxUnits: number;
  /** Aborted when the session ends early, so an upstream request does not keep running. */
  signal?: AbortSignal;
}

export interface ModelProvider {
  readonly name: "mock" | "groq";
  /** Model id for real providers, e.g. "openai/gpt-oss-20b". */
  readonly model?: string;
  stream(req: ModelRequest): AsyncIterable<string>;
}

export type ModelErrorCode = "rate_limited" | "model_timeout" | "model_interrupted" | "model_rejected" | "model_unavailable";

/** A failure of the upstream model. Messages never contain credentials. */
export class ModelError extends Error {
  constructor(readonly code: ModelErrorCode, message: string) {
    super(message);
  }
}

/** The default: deterministic canned text, no network, no key. Used by CI, tests and the public site. */
export function mockProvider(): ModelProvider {
  return {
    name: "mock",
    async *stream(req) {
      for (const text of mockModel(req.maxUnits, mockSkip(req))) yield text;
    },
  };
}
