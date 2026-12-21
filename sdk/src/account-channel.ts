import { randomBytes } from "node:crypto";
import { Address, Keypair, StrKey, rpc } from "@stellar/stellar-sdk";
import { Ed25519Signer } from "smart-account-kit";
import { addr, i128 } from "./chain.js";
import { openArgs } from "./channel.js";
import type { AccountEnv } from "./env.js";
import {
  ED25519_VERIFIER, prepareAccountCall, submitAsAccount, submitExpectedFailure,
  type AccountCall, type FailedOnChain, type InvocationContext,
} from "./smart-account.js";

/** Picks the context rule for each context of a channel open: open, constructor and token transfer. */
export const ruleIdsFor = (env: AccountEnv) => (contexts: InvocationContext[]): number[] =>
  contexts.map((c) => (c.fn === "open" ? env.rules.open : c.fn === "transfer" ? env.rules.token : env.rules.default));

export function openCall(env: AccountEnv, amount: bigint, provider: string): AccountCall {
  return {
    cfg: env.chain,
    accountId: env.accountId,
    feePayer: env.issuer,
    signer: Ed25519Signer.fromSecret(env.agentSigner.secret(), ED25519_VERIFIER),
    contract: env.factoryId,
    method: "open",
    args: openArgs({
      factoryId: env.factoryId,
      tokenId: env.tokenId,
      funderAddress: env.accountId,
      providerPublicKey: provider,
      commitmentPublicKey: env.commitment.publicKey(),
      amount,
      refundWaitingPeriod: 100,
    }),
    ruleIds: ruleIdsFor(env),
  };
}

/** The agent opens a channel funded by the smart account; policies must approve. Throws PolicyRejection otherwise. */
export async function openChannelAsAccount(env: AccountEnv, amount: bigint, provider = env.provider.publicKey()) {
  const res = await submitAsAccount(openCall(env, amount, provider));
  if (!res.returnValue) throw new Error("factory.open returned no value");
  return { channelId: Address.fromScVal(res.returnValue).toString(), txHash: res.hash };
}

export interface Attempt { name: string; attempt: string; call: AccountCall }

/** The four attempts the policies must reject. `stranger` and `random` default to fresh random addresses. */
export function rejectionAttempts(env: AccountEnv, goodAmount: bigint, overCapAmount: bigint): Attempt[] {
  const stranger = Keypair.random().publicKey();
  // A random contract address: recording simulation needs a recipient the token can credit; a random
  // classic account without a TUSD trustline would fail earlier with the token's own error #13.
  const random = StrKey.encodeContract(randomBytes(32));
  const transfer = (to: string): AccountCall => ({
    ...openCall(env, 0n, env.provider.publicKey()),
    contract: env.tokenId,
    method: "transfer",
    args: [addr(env.accountId), addr(to), i128(1n)],
  });
  return [
    { name: "provider outside the allowlist", attempt: `open(to=${stranger}, ${goodAmount})`, call: openCall(env, goodAmount, stranger) },
    { name: "deposit above the per-channel cap", attempt: `open(to=provider, ${overCapAmount})`, call: openCall(env, overCapAmount, env.provider.publicKey()) },
    { name: "arbitrary transfer by the agent key (to the provider)", attempt: `token.transfer(account -> provider, 1)`, call: transfer(env.provider.publicKey()) },
    { name: "arbitrary transfer by the agent key (to a random contract address)", attempt: `token.transfer(account -> ${random}, 1)`, call: transfer(random) },
  ];
}

/** A simulation of the valid open, used only as the source of resources (footprint, fee) for failing calls. */
export async function validOpenDonor(env: AccountEnv, amount: bigint): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  const prepared = await prepareAccountCall(openCall(env, amount, env.provider.publicKey()));
  const donor = await prepared.srv.simulateTransaction(prepared.tx);
  if (rpc.Api.isSimulationError(donor)) throw new Error(`donor simulation failed: ${donor.error}`);
  return donor;
}

export interface RejectionProof { name: string; attempt: string; failed: FailedOnChain }

/** Submits attempts the policies must reject, as real (failed) transactions. */
export async function proveRejections(env: AccountEnv, goodAmount: bigint, overCapAmount: bigint): Promise<RejectionProof[]> {
  const donor = await validOpenDonor(env, goodAmount);
  const out: RejectionProof[] = [];
  for (const a of rejectionAttempts(env, goodAmount, overCapAmount)) {
    out.push({ name: a.name, attempt: a.attempt, failed: await submitExpectedFailure(a.call, donor) });
  }
  return out;
}
