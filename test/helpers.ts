import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE } from "../sdk/src/chain.js";
import type { ChainPort, ChannelInfo } from "../gateway/src/ports.js";
import type { MeterConfig } from "../gateway/src/meter.js";

export const CHANNEL = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";
export const OTHER_CHANNEL = "CDWHVAOPWUY7MQP3X4LCEY6RD3IBGSPZIRMMRYIYQFPYDZQTJFVKHQBN";

export const commitmentKey = Keypair.random();
export const provider = Keypair.random();

export const meterCfg: MeterConfig = {
  providerPublicKey: provider.publicKey(),
  passphrase: TESTNET_PASSPHRASE,
  pricePerToken: 100n,
  creditWindow: 48,
};

export const channelInfo = (over: Partial<ChannelInfo> = {}): ChannelInfo => ({
  from: Keypair.random().publicKey(),
  to: provider.publicKey(),
  token: OTHER_CHANNEL,
  deposited: 5_000_000n,
  commitmentKey: commitmentKey.publicKey(),
  ...over,
});

export class FakeChain implements ChainPort {
  closes: { channel: string; amount: bigint; sig: Buffer }[] = [];
  closing = new Set<string>();
  constructor(public info: ChannelInfo | null = channelInfo()) {}
  getChannel(): Promise<ChannelInfo | undefined> { return Promise.resolve(this.info ?? undefined); }
  close(channel: string, amount: bigint, sig: Buffer): Promise<string> {
    this.closes.push({ channel, amount, sig });
    return Promise.resolve(`tx${this.closes.length}`);
  }
  closeEvents(ids: string[], cursor: number | undefined) {
    return Promise.resolve({ channels: ids.filter((i) => this.closing.has(i)), cursor: (cursor ?? 0) + 1 });
  }
}
