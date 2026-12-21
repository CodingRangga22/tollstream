/* eslint-disable @typescript-eslint/no-explicit-any */
/**
 * Risk R4 spike (read-only apart from one funding transfer): records the authorization tree of
 * factory.open when the funder is a contract address, to see which contexts a smart account must authorize.
 * Usage: pnpm exec tsx scripts/spike-auth-tree.ts   (needs `pnpm bootstrap` and `pnpm demo` first)
 */
import { Address, Keypair, Operation, TransactionBuilder, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { addr, invoke, i128, submit, defaultChain } from "../sdk/src/chain.js";
import { openOperation } from "../sdk/src/channel.js";
import { loadEnv } from "../sdk/src/env.js";
import { readFileSync } from "node:fs";

const env = loadEnv();
const dep = JSON.parse(readFileSync("deployments/testnet.json", "utf8"));
// Stand-in for a smart account: any existing contract address (the demo channel).
const probe: string = dep.demo.coreLoop.channelId;

const fund = await submit(defaultChain, env.agent, invoke(env.tokenId, "transfer", [addr(env.agent.publicKey()), addr(probe), i128(1_000_000n)]));
console.log("fund probe tx", fund.hash);

const srv = new rpc.Server(defaultChain.rpcUrl);
const acct = await srv.getAccount(env.agent.publicKey());
const tx = new TransactionBuilder(acct, { fee: "1000000", networkPassphrase: defaultChain.passphrase })
  .addOperation(openOperation({ factoryId: env.factoryId, tokenId: env.tokenId, funderAddress: probe, providerPublicKey: env.provider.publicKey(), commitmentPublicKey: env.commitment.publicKey(), amount: 500_000n, refundWaitingPeriod: 100 }))
  .setTimeout(60).build();
const sim = await srv.simulateTransaction(tx);
if (rpc.Api.isSimulationError(sim)) { console.log("SIM ERROR", sim.error); process.exit(1); }

function walk(inv: any, depth: number): void {
  const pad = "  ".repeat(depth);
  const f = inv.function;
  const c = f.contractFn ?? f.value;
  const name = c?.functionName ?? "?";
  const contract = c?.contractAddress ? Address.fromScAddress(c.contractAddress).toString().slice(0, 8) : f.type;
  console.log(`${pad}${contract}…  fn=${String(name)}  args=${c?.args?.length ?? 0}`);
  (inv.subInvocations ?? []).forEach((s: unknown) => walk(s, depth + 1));
}
for (const a of (sim.result?.auth ?? []) as any[]) {
  console.log("auth entry, credentials type:", a.credentials.type);
  walk(a.rootInvocation, 1);
}
void Keypair; void Operation; void scValToNative;
