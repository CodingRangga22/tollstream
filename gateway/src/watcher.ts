import type { ChainPort } from "./ports.js";
import type { CommitmentStore } from "./store.js";

/**
 * Settles on-chain when a funder calls `close_start`: the provider must submit its highest
 * commitment before the refund waiting period ends. Returns the channels settled in this pass.
 */
export async function settleClosing(
  chain: ChainPort,
  store: CommitmentStore,
  cursor: number | undefined,
): Promise<{ settled: { channel: string; txHash: string; amount: bigint }[]; cursor: number }> {
  const open = store.openChannels();
  const { channels, cursor: next } = await chain.closeEvents(open.map((c) => c.channel), cursor);
  const settled: { channel: string; txHash: string; amount: bigint }[] = [];
  for (const channel of channels) {
    const c = store.get(channel);
    if (!c || c.closed) continue;
    const txHash = await chain.close(channel, c.amount, Buffer.from(c.signature, "hex"));
    store.markClosed(channel);
    settled.push({ channel, txHash, amount: c.amount });
  }
  return { settled, cursor: next };
}
