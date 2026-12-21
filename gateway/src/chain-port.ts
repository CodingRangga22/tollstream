import { Keypair, StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { view, type ChainConfig } from "../../sdk/src/chain.js";
import { closeChannel } from "../../sdk/src/channel.js";
import type { ChainPort, ChannelInfo } from "./ports.js";

/** Reads the ed25519 commitment key from the channel's instance storage (there is no getter). */
async function readCommitmentKey(srv: rpc.Server, channelId: string): Promise<string | undefined> {
  const entry = await srv.getContractData(
    channelId,
    xdr.ScVal.scvLedgerKeyContractInstance(),
    rpc.Durability.Persistent,
  );
  const data = entry.val;
  if (!("contractData" in data)) return undefined;
  const val = data.contractData.val;
  if (val.type !== "scvContractInstance") return undefined;
  for (const e of val.instance.storage ?? []) {
    const k = scValToNative(e.key) as unknown;
    if (Array.isArray(k) && k[0] === "CommitmentKey" && e.val.type === "scvBytes") {
      return StrKey.encodeEd25519PublicKey(Buffer.from(e.val.bytes.value ?? e.val.bytes as unknown as Uint8Array));
    }
  }
  return undefined;
}

export class StellarChainPort implements ChainPort {
  private readonly srv: rpc.Server;

  constructor(private readonly cfg: ChainConfig, private readonly provider: Keypair) {
    this.srv = new rpc.Server(cfg.rpcUrl);
  }

  async getChannel(channelId: string): Promise<ChannelInfo | undefined> {
    if (!StrKey.isValidContract(channelId)) return undefined;
    const src = this.provider.publicKey();
    try {
      const [from, to, token, deposited, commitmentKey] = await Promise.all([
        view(this.cfg, src, channelId, "from"),
        view(this.cfg, src, channelId, "to"),
        view(this.cfg, src, channelId, "token"),
        view(this.cfg, src, channelId, "deposited"),
        readCommitmentKey(this.srv, channelId),
      ]);
      if (!commitmentKey) return undefined;
      return { from: String(from), to: String(to), token: String(token), deposited: BigInt(deposited as bigint), commitmentKey };
    } catch {
      return undefined;
    }
  }

  close(channelId: string, amount: bigint, signature: Buffer): Promise<string> {
    return closeChannel(this.cfg, this.provider, channelId, amount, signature);
  }

  async closeEvents(channelIds: string[], cursor: number | undefined) {
    if (channelIds.length === 0) return { channels: [], cursor: cursor ?? 0 };
    const latest = (await this.srv.getLatestLedger()).sequence;
    const startLedger = cursor && cursor > 0 ? cursor : Math.max(latest - 1000, 1);
    const closing = new Set<string>();
    // RPC accepts at most 5 contract ids per filter.
    for (let i = 0; i < channelIds.length; i += 5) {
      const res = await this.srv.getEvents({
        startLedger,
        filters: [{ type: "contract", contractIds: channelIds.slice(i, i + 5) }],
        limit: 200,
      });
      for (const ev of res.events) {
        const first = ev.topic[0] ? (scValToNative(ev.topic[0]) as unknown) : undefined;
        if (first === "close" && ev.contractId) closing.add(ev.contractId.toString());
      }
    }
    return { channels: [...closing], cursor: latest + 1 };
  }
}
