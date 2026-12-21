import { Address, Keypair, rpc } from "@stellar/stellar-sdk";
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

function openCall(env: AccountEnv, amount: bigint, provider: string): AccountCall {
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

export interface RejectionProof { name: string; attempt: string; failed: FailedOnChain }

/** Submits the three attempts the policies must reject, as real (failed) transactions. */
export async function proveRejections(env: AccountEnv, goodAmount: bigint, overCapAmount: bigint): Promise<RejectionProof[]> {
  const prepared = await prepareAccountCall(openCall(env, goodAmount, env.provider.publicKey()));
  const donor = await prepared.srv.simulateTransaction(prepared.tx);
  if (rpc.Api.isSimulationError(donor)) throw new Error(`donor simulation failed: ${donor.error}`);
  const stranger = Keypair.random().publicKey();
  const arbitraryTransfer: AccountCall = {
    ...openCall(env, 0n, env.provider.publicKey()),
    contract: env.tokenId,
    method: "transfer",
    args: [addr(env.accountId), addr(env.provider.publicKey()), i128(1n)],
  };
  return [
    { name: "provider outside the allowlist", attempt: `open(to=${stranger}, ${goodAmount})`, failed: await submitExpectedFailure(openCall(env, goodAmount, stranger), donor) },
    { name: "deposit above the per-channel cap", attempt: `open(to=provider, ${overCapAmount})`, failed: await submitExpectedFailure(openCall(env, overCapAmount, env.provider.publicKey()), donor) },
    { name: "arbitrary transfer by the agent key", attempt: `token.transfer(account -> provider, 1)`, failed: await submitExpectedFailure(arbitraryTransfer, donor) },
  ];
}
