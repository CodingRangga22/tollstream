import { Address, Keypair, xdr } from "@stellar/stellar-sdk";
import { randomBytes } from "node:crypto";
import { addr, bytes, i128, invoke, submit, u32, type ChainConfig } from "./chain.js";

export interface OpenParams {
  factoryId: string;
  tokenId: string;
  funder: Keypair;
  providerPublicKey: string;
  commitmentPublicKey: string;
  /** Initial deposit in token base units (7 decimals). */
  amount: bigint;
  /** Ledgers the provider has to settle after close_start (about 5 s each). */
  refundWaitingPeriod: number;
}

export interface OpenedChannel {
  channelId: string;
  txHash: string;
}

/** Deploys a channel through the factory; the funder signs as transaction source. */
export async function openChannel(cfg: ChainConfig, p: OpenParams): Promise<OpenedChannel> {
  const op = openOperation(p);
  const res = await submit(cfg, p.funder, op);
  if (!res.returnValue) throw new Error("factory.open returned no value");
  return { channelId: Address.fromScVal(res.returnValue).toString(), txHash: res.hash };
}

export type OpenArgsParams = Omit<OpenParams, "funder"> & { funderAddress?: string; funder?: Keypair };

/** Arguments of `factory.open`, reusable when a smart account is the funder. */
export function openArgs(p: OpenArgsParams): xdr.ScVal[] {
  const from = p.funderAddress ?? p.funder?.publicKey();
  if (!from) throw new Error("openArgs needs funder or funderAddress");
  return [
    bytes(randomBytes(32)),
    addr(p.tokenId),
    addr(from),
    bytes(Keypair.fromPublicKey(p.commitmentPublicKey).rawPublicKey()),
    addr(p.providerPublicKey),
    i128(p.amount),
    u32(p.refundWaitingPeriod),
  ];
}

export function openOperation(p: OpenArgsParams): xdr.Operation {
  return invoke(p.factoryId, "open", openArgs(p));
}

/** Provider settles the highest commitment and closes the channel (refund goes to the funder). */
export async function closeChannel(
  cfg: ChainConfig,
  provider: Keypair,
  channelId: string,
  amount: bigint,
  signature: Buffer,
): Promise<string> {
  const res = await submit(cfg, provider, invoke(channelId, "close", [i128(amount), bytes(signature)]));
  return res.hash;
}

/** Funder asks to close; effective after the refund waiting period. */
export async function closeStart(cfg: ChainConfig, funder: Keypair, channelId: string): Promise<string> {
  return (await submit(cfg, funder, invoke(channelId, "close_start", []))).hash;
}
