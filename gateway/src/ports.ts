/** What the gateway needs to know about a channel, read from the chain. */
export interface ChannelInfo {
  from: string;
  to: string;
  token: string;
  /** Total deposited (balance + withdrawn), token base units. */
  deposited: bigint;
  /** ed25519 public key (G... strkey) that signs commitments. */
  commitmentKey: string;
}

/** Chain access, injected so the gateway logic is testable without a network. */
export interface ChainPort {
  getChannel(channelId: string): Promise<ChannelInfo | undefined>;
  /** Submits `close(amount, sig)` as the provider; returns the tx hash. */
  close(channelId: string, amount: bigint, signature: Buffer): Promise<string>;
  /** Channel ids (from the given set) that emitted a Close event since `cursor`. */
  closeEvents(channelIds: string[], cursor: number | undefined): Promise<{ channels: string[]; cursor: number }>;
}
