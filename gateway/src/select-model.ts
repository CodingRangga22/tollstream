import { loadDotEnv } from "../../sdk/src/env.js";
import { groqProvider } from "./groq-model.js";
import { mockProvider, type ModelProvider } from "./model.js";

/** Model listed as active by GET /openai/v1/models with the author's key on 2026-12-21. Check the list yourself before relying on it. */
export const DEFAULT_GROQ_MODEL = "openai/gpt-oss-20b";

/**
 * MODEL_PROVIDER=mock (default) | groq. GROQ_API_KEY is read here, on the server side only, from .env or the
 * environment. It is never logged, returned to clients or written to a file.
 */
export function modelFromEnv(vars: Record<string, string | undefined> = { ...loadDotEnv(), ...process.env }, onHeaders?: (h: Headers) => void): ModelProvider {
  const which = (vars["MODEL_PROVIDER"] ?? "mock").trim().toLowerCase();
  if (which === "mock") return mockProvider();
  if (which !== "groq") throw new Error(`MODEL_PROVIDER must be "mock" or "groq", got "${which}"`);
  const apiKey = vars["GROQ_API_KEY"]?.trim();
  if (!apiKey) throw new Error("MODEL_PROVIDER=groq needs GROQ_API_KEY in .env or the environment (create one at console.groq.com)");
  return groqProvider({ apiKey, model: vars["GROQ_MODEL"]?.trim() || DEFAULT_GROQ_MODEL, ...(onHeaders ? { onHeaders } : {}) });
}
