import { randomBytes } from "node:crypto";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { openChannelAsAccount } from "../../sdk/src/account-channel.js";
import { signCommitment } from "../../sdk/src/commitment.js";
import type { AccountEnv } from "../../sdk/src/env.js";
import type { ChainPort, ChannelInfo } from "./ports.js";

/**
 * The paying side of a local chat. The gateway process plays the agent here, as the CLI demos do: it opens
 * the channel from the policy-limited smart account and signs the IOUs. It exists only for the localhost chat.
 */
export interface AgentPort {
  /** Opens a channel funded with `deposit` base units; the smart account's policies may refuse (it throws). */
  openChannel(deposit: bigint): Promise<{ channelId: string; txHash: string }>;
  /** Signature (hex) over the cumulative `amount` for `channelId`. */
  sign(channelId: string, amount: bigint): string;
}

/** Real testnet agent. Untested end to end: it needs a funded smart account and spends against its daily limit. */
export function stellarAgent(env: AccountEnv): AgentPort {
  return {
    openChannel: (deposit) => openChannelAsAccount(env, deposit),
    sign: (channelId, amount) => signCommitment(env.commitment, channelId, amount, env.chain.passphrase).toString("hex"),
  };
}

/**
 * In-memory stand-in for the chain and the agent: nothing is sent anywhere. Used by the unit tests and by
 * `CHAT_CHAIN=fake` (UI development). Channel ids are valid contract addresses so commitments still verify.
 */
export class FakeBackend implements ChainPort, AgentPort {
  readonly commitment = Keypair.random();
  readonly provider = Keypair.random();
  readonly passphrase = "Test SDF Network ; September 2015";
  opened: { channelId: string; deposit: bigint }[] = [];
  closes: { channel: string; amount: bigint }[] = [];
  /** Make the next openChannel fail with this message (simulates a policy refusal). */
  failOpen: string | undefined;
  private n = 0;

  openChannel(deposit: bigint): Promise<{ channelId: string; txHash: string }> {
    if (this.failOpen) return Promise.reject(new Error(this.failOpen));
    const channelId = StrKey.encodeContract(randomBytes(32));
    this.n += 1;
    this.opened.push({ channelId, deposit });
    return Promise.resolve({ channelId, txHash: `fake-open-${this.n}` });
  }

  sign(channelId: string, amount: bigint): string {
    return signCommitment(this.commitment, channelId, amount, this.passphrase).toString("hex");
  }

  getChannel(channelId: string): Promise<ChannelInfo | undefined> {
    const o = this.opened.find((x) => x.channelId === channelId);
    return Promise.resolve(o && { from: "GFAKE", to: this.provider.publicKey(), token: "CFAKE", deposited: o.deposit, commitmentKey: this.commitment.publicKey() });
  }

  close(channel: string, amount: bigint): Promise<string> {
    this.closes.push({ channel, amount });
    return Promise.resolve(`fake-close-${this.closes.length}`);
  }

  closeEvents(): Promise<{ channels: string[]; cursor: number }> {
    return Promise.resolve({ channels: [], cursor: 0 });
  }
}
