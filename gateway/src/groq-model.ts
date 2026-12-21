import { ModelError, type ChatTurn, type ModelProvider, type ModelRequest } from "./model.js";

export const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
/** On the public /stream endpoint the prompt is fixed on the server. Only the localhost chat service passes conversation turns. */
export const GROQ_SYSTEM_PROMPT = "You are a concise assistant. Reply in plain text without markdown, in about 250 words.";
export const GROQ_USER_PROMPT = "Explain how pay-per-token payments over payment channels work, in plain language.";
/** Upper bound on completion size, whatever the caller asks for. */
export const GROQ_MAX_COMPLETION = 300;

export interface GroqConfig {
  apiKey: string;
  model: string;
  baseUrl?: string;
  /** Time to get response headers. */
  connectTimeoutMs?: number;
  /** Longest silence between stream chunks. */
  idleTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Called once with the response headers (used to record the account's rate limits). Never contains the key. */
  onHeaders?: (headers: Headers) => void;
}

function redact(text: string, key: string): string {
  return key ? text.split(key).join("<key>") : text;
}

/**
 * Body of a chat completion request. Only fields Groq accepts are sent: no logprobs, top_logprobs,
 * logit_bias or messages[].name; n is 1; temperature is above zero.
 */
export function buildGroqBody(model: string, maxUnits: number, turns?: ChatTurn[]): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model,
    messages: turns?.length
      ? [{ role: "system", content: GROQ_SYSTEM_PROMPT }, ...turns.map((t) => ({ role: t.role, content: t.content }))]
      : [
          { role: "system", content: GROQ_SYSTEM_PROMPT },
          { role: "user", content: GROQ_USER_PROMPT },
        ],
    stream: true,
    n: 1,
    temperature: 0.7,
    max_completion_tokens: Math.max(1, Math.min(maxUnits, GROQ_MAX_COMPLETION)),
  };
  // Reasoning models: keep reasoning low and out of the stream, so it is neither shown nor billed as units.
  if (model.startsWith("openai/gpt-oss")) {
    body["reasoning_effort"] = "low";
    body["include_reasoning"] = false;
  }
  return body;
}

export function groqProvider(cfg: GroqConfig): ModelProvider {
  const base = cfg.baseUrl ?? GROQ_BASE_URL;
  const doFetch = cfg.fetchImpl ?? fetch;
  const connectMs = cfg.connectTimeoutMs ?? 15_000;
  const idleMs = cfg.idleTimeoutMs ?? 20_000;

  async function* stream(req: ModelRequest): AsyncGenerator<string> {
    const ctl = new AbortController();
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = (ms: number): void => {
      clearTimeout(timer);
      timer = setTimeout(() => { timedOut = true; ctl.abort(); }, ms);
    };
    const onExternalAbort = (): void => ctl.abort();
    req.signal?.addEventListener("abort", onExternalAbort);

    try {
      arm(connectMs);
      let res: Response;
      try {
        res = await doFetch(`${base}/chat/completions`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: `Bearer ${cfg.apiKey}` },
          body: JSON.stringify(buildGroqBody(cfg.model, req.maxUnits, req.messages)),
          signal: ctl.signal,
        });
      } catch (e) {
        if (req.signal?.aborted) return;
        if (timedOut) throw new ModelError("model_timeout", "Groq did not answer in time");
        throw new ModelError("model_unavailable", redact(`could not reach Groq: ${e instanceof Error ? e.message : "network error"}`, cfg.apiKey));
      }
      cfg.onHeaders?.(res.headers);

      if (!res.ok) {
        const detail = redact((await res.text().catch(() => "")).slice(0, 200), cfg.apiKey);
        if (res.status === 429) {
          const wait = res.headers.get("retry-after");
          throw new ModelError("rate_limited", `Groq rate limit reached (free tier)${wait ? `; retry after ${wait} s` : ""}. Not retrying.`);
        }
        if (res.status === 401 || res.status === 403) throw new ModelError("model_rejected", `Groq refused the API key (HTTP ${res.status})`);
        if (res.status >= 500) throw new ModelError("model_unavailable", `Groq is unavailable (HTTP ${res.status})`);
        throw new ModelError("model_rejected", `Groq rejected the request (HTTP ${res.status}): ${detail}`);
      }
      if (!res.body) throw new ModelError("model_interrupted", "Groq sent no stream");

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buf = "";
      let units = 0;
      let finished = false;
      for (;;) {
        arm(idleMs);
        let chunk: ReadableStreamReadResult<Uint8Array>;
        try {
          chunk = await reader.read();
        } catch {
          if (req.signal?.aborted) return;
          if (timedOut) throw new ModelError("model_timeout", "Groq stopped sending data");
          throw new ModelError("model_interrupted", "the connection to Groq dropped mid-stream");
        }
        clearTimeout(timer); // no idle timer while the consumer works (it may pause until the payer signs)
        if (chunk.done) break;
        buf += decoder.decode(chunk.value, { stream: true });
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("data:")) continue;
          const data = line.slice(5).trim();
          if (data === "[DONE]") { finished = true; continue; }
          let json: { choices?: { delta?: { content?: unknown }; finish_reason?: string | null }[] };
          try { json = JSON.parse(data) as typeof json; } catch { continue; }
          const choice = json.choices?.[0];
          // Only `content` is metered. `reasoning` (if the model sends any) is neither shown nor charged.
          const text = choice?.delta?.content;
          if (typeof text === "string" && text.length > 0) {
            units++;
            yield text;
            if (units >= req.maxUnits) return;
          }
          if (choice?.finish_reason) finished = true;
        }
      }
      if (!finished) throw new ModelError("model_interrupted", "the stream from Groq ended early");
    } finally {
      clearTimeout(timer);
      req.signal?.removeEventListener("abort", onExternalAbort);
      ctl.abort();
    }
  }

  return { name: "groq", model: cfg.model, stream };
}
