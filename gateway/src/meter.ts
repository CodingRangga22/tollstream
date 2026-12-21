import { verifyCommitment } from "../../sdk/src/commitment.js";
import type { ChannelInfo } from "./ports.js";
import type { CommitmentStore } from "./store.js";

export type RejectCode =
  | "wrong_channel"
  | "not_increasing"
  | "above_deposit"
  | "bad_signature"
  | "wrong_provider"
  | "channel_not_found"
  | "channel_closed";

export class Rejection extends Error {
  constructor(readonly code: RejectCode, message: string) {
    super(message);
    this.name = "Rejection";
  }
}

export interface MeterConfig {
  providerPublicKey: string;
  passphrase: string;
  /** Token base units charged per generated token. */
  pricePerToken: bigint;
  /** Max tokens served ahead of the last valid commitment. */
  creditWindow: number;
}

/** Checks that a channel can be served by this provider. */
export function checkChannel(info: ChannelInfo | undefined, cfg: MeterConfig): ChannelInfo {
  if (!info) throw new Rejection("channel_not_found", "channel not found on-chain");
  if (info.to !== cfg.providerPublicKey) {
    throw new Rejection("wrong_provider", `channel pays ${info.to}, not this provider`);
  }
  return info;
}

/**
 * Per-connection metering. `paidBase` is the cumulative amount covered by valid commitments,
 * `served` counts tokens generated in this session; the baseline is whatever the store already
 * holds for the channel, so cumulative commitments keep working across sessions.
 */
export class Meter {
  private served = 0;
  private readonly sessionStart: bigint;

  constructor(
    private readonly channelId: string,
    private readonly info: ChannelInfo,
    private readonly store: CommitmentStore,
    private readonly cfg: MeterConfig,
  ) {
    this.sessionStart = store.get(channelId)?.amount ?? 0n;
  }

  private get baseline(): bigint {
    return this.store.get(this.channelId)?.amount ?? 0n;
  }

  get servedTokens(): number {
    return this.served;
  }

  /** Amount the client must commit to for everything served so far. */
  get owed(): bigint {
    return this.sessionStart + BigInt(this.served) * this.cfg.pricePerToken;
  }

  /** Tokens served but not yet covered by a valid commitment. */
  get unpaidTokens(): number {
    const covered = this.baseline - this.sessionStart;
    const paidTokens = covered <= 0n ? 0 : Number(covered / this.cfg.pricePerToken);
    return this.served - paidTokens;
  }

  /** False when the credit window is used up: the stream must pause. */
  canServe(): boolean {
    return this.unpaidTokens < this.cfg.creditWindow && this.owed + this.cfg.pricePerToken <= this.info.deposited;
  }

  recordServed(): void {
    this.served += 1;
  }

  /** Validates and persists a commitment. Throws Rejection with a stable code. */
  accept(channelId: string, amount: bigint, signatureHex: string): void {
    if (channelId !== this.channelId) throw new Rejection("wrong_channel", "commitment is for a different channel");
    if (this.store.get(this.channelId)?.closed) throw new Rejection("channel_closed", "channel already closed");
    if (amount > this.info.deposited) throw new Rejection("above_deposit", "commitment exceeds channel deposit");
    if (amount <= this.baseline) throw new Rejection("not_increasing", "commitment must be higher than the last one");
    const sig = Buffer.from(signatureHex, "hex");
    if (!verifyCommitment(this.info.commitmentKey, channelId, amount, sig, this.cfg.passphrase)) {
      throw new Rejection("bad_signature", "commitment signature does not verify");
    }
    if (!this.store.putIfHigher(channelId, amount, signatureHex)) {
      throw new Rejection("not_increasing", "commitment must be higher than the last one");
    }
  }
}
