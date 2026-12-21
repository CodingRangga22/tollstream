const WORDS =
  "Streaming payments let an agent pay for exactly the words it receives. Each token is metered on the gateway, " +
  "every few tokens the agent signs a new cumulative promise, and the stream pauses the moment promises stop. " +
  "Nothing here calls a real model: this is a deterministic mock so the demo needs no API key.";

/** Deterministic token stream: the same prompt always yields the same words. */
export function* mockModel(prompt: string, maxTokens: number): Generator<string> {
  const words = WORDS.split(" ");
  const offset = [...prompt].reduce((a, c) => (a + c.charCodeAt(0)) % words.length, 0);
  for (let i = 0; i < maxTokens; i++) {
    yield (words[(offset + i) % words.length] ?? "") + " ";
  }
}
