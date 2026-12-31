/**
 * Captures and decodes the on-chain evidence for the policy rejections:
 *  - diagnostic events of each failed transaction (getTransaction), reduced to who threw which error code,
 *  - the footprint the transaction declared, checked against the keys a real execution would add,
 *  - the error text RPC simulation gives for the same attempt.
 * Writes deployments/rejections.json. With `--submit-new` it also submits the attempts listed in NEW_CASES.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  Account, Contract, Operation, SorobanDataBuilder, StrKey, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import { txLink } from "../sdk/src/chain.js";
import { loadAccountEnv } from "../sdk/src/env.js";
import { openCall, rejectionAttempts, validOpenDonor } from "../sdk/src/account-channel.js";
import { prepareAccountCall, sendAndWait, submitExpectedFailure } from "../sdk/src/smart-account.js";

const env = loadAccountEnv();
const srv = new rpc.Server(env.chain.rpcUrl);
const dep = JSON.parse(readFileSync("deployments/testnet.json", "utf8")) as {
  smartAccount: { ed25519Verifier: string };
  demo: { rejections: { name: string; attempt: string; txHash: string }[] };
};

const labels: Record<string, string> = {
  [env.accountId]: "smart account",
  [env.factoryId]: "channel factory",
  [env.tokenId]: "TUSD token (SAC)",
  [env.providerPolicyId]: "provider-policy",
  [env.spendingLimitPolicyId]: "spending-limit policy",
  [dep.smartAccount.ed25519Verifier]: "ed25519 verifier",
};
const label = (id: string | undefined): string => (id ? labels[id] ?? "unknown contract" : "host");

const bytesToHex = (b: Uint8Array): string => Buffer.from(b).toString("hex");
function native(v: xdr.ScVal): unknown {
  try {
    return JSON.parse(JSON.stringify(scValToNative(v), (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x instanceof Uint8Array ? bytesToHex(x) : x)));
  } catch {
    return v.type;
  }
}

interface DecodedEvent { index: number; contract?: string; contractLabel: string; kind: string; topics: unknown[] }

function decodeEvents(list: unknown[]): DecodedEvent[] {
  return list.map((raw, index) => {
    const e = (raw as { event: xdr.ContractEvent }).event;
    const id = e.contractId ? StrKey.encodeContract(Buffer.from((e.contractId as unknown as { value: Uint8Array }).value)) : undefined;
    const topics = e.body.v0.topics.map(native);
    return { index, contract: id, contractLabel: label(id), kind: String(topics[0] ?? ""), topics: topics.slice(1) };
  });
}

/** Reduces events to the error chain (who threw which code) and the call order. */
function summarize(events: DecodedEvent[]) {
  const errors = events
    .filter((e) => e.kind === "error")
    .map((e) => {
      const t = e.topics[0] as { type?: string; code?: unknown } | undefined;
      return { eventIndex: e.index, thrownIn: e.contractLabel, contract: e.contract, errorType: t?.type, errorCode: t?.code };
    });
  const sequence = events
    .filter((e) => e.kind === "fn_call" || e.kind === "fn_return")
    .map((e) => `${e.kind} ${e.topics[1] ?? ""}`.trim());
  return { errors, firstError: errors[0], callSequence: sequence };
}

function footprintKeys(sorobanData: xdr.SorobanTransactionData) {
  const describe = (k: xdr.LedgerKey): { type: string; contract?: string; label?: string } => {
    if (k.type === "contractData") {
      const c = k.contractData.contract;
      const id = c.type === "scAddressTypeContract" ? StrKey.encodeContract(Buffer.from((c.contractId as unknown as { value: Uint8Array }).value)) : undefined;
      return { type: "contractData", contract: id, label: label(id) };
    }
    return { type: k.type };
  };
  const fp = sorobanData.resources.footprint;
  return { readOnly: fp.readOnly.map(describe), readWrite: fp.readWrite.map(describe) };
}

async function decodeTx(hash: string) {
  const t = await srv.getTransaction(hash);
  if (t.status === "NOT_FOUND") throw new Error(`${hash} is no longer available from RPC`);
  const events = decodeEvents((t as unknown as { diagnosticEventsXdr?: unknown[] }).diagnosticEventsXdr ?? []);
  const env1 = t.envelopeXdr as xdr.TransactionEnvelope;
  const ext = env1.type === "envelopeTypeTx" ? env1.v1.tx.ext : undefined;
  const sorobanData = ext && "sorobanData" in ext ? (ext.sorobanData as xdr.SorobanTransactionData) : undefined;
  const fp = sorobanData ? footprintKeys(sorobanData) : undefined;
  const known = new Set(Object.keys(labels));
  const touched = fp ? [...fp.readOnly, ...fp.readWrite] : [];
  const unknownContracts = [...new Set(touched.filter((k) => k.contract && !known.has(k.contract)).map((k) => k.contract))];
  const systemErrors = events.filter((e) => e.kind === "error").flatMap((e) => (e.topics as { type?: string; code?: unknown }[]).filter((t) => t.type && t.type !== "contract").map((t) => `${t.type}:${String(t.code)}`));
  return {
    txHash: hash, explorer: txLink(hash), status: t.status, ledger: t.ledger, ...summarize(events),
    systemLevelErrors: [...new Set(systemErrors)],
    footprint: fp && {
      readOnlyCount: fp.readOnly.length,
      readWriteCount: fp.readWrite.length,
      keyTypes: touched.reduce<Record<string, number>>((acc, k) => ({ ...acc, [k.type]: (acc[k.type] ?? 0) + 1 }), {}),
      containsTrustlineKey: touched.some((k) => k.type === "trustline"),
      contractsTouched: [...new Set(touched.filter((k) => k.label).map((k) => k.label))],
      // Contracts outside our known set: the channel the *valid donor open* created, not the failing call's own channel.
      unknownContractsInFootprint: unknownContracts,
    },
    allEventsCount: events.length,
  };
}

async function simulationText(call: Parameters<typeof prepareAccountCall>[0]) {
  const p = await prepareAccountCall(call);
  const sim = await p.srv.simulateTransaction(p.tx);
  if (!rpc.Api.isSimulationError(sim)) return { accepted: true as const };
  const events = decodeEvents((sim.events ?? []) as unknown[]);
  return { accepted: false as const, simulateTransactionError: sim.error, ...summarize(events) };
}

/** Horizon's view of a transaction: proves `successful: false` and gives the ledger close time (UTC). */
async function horizonView(hash: string) {
  const r = await fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`);
  if (!r.ok) throw new Error(`Horizon returned ${r.status} for ${hash}`);
  const t = (await r.json()) as { successful: boolean; ledger: number; created_at: string; result_xdr: string };
  return { horizonSuccessful: t.successful, horizonLedger: t.ledger, createdAtUtc: t.created_at, resultXdr: t.result_xdr };
}

/**
 * Fifth case: a valid open (approved provider, deposit under the per-channel cap) that only the spending-limit
 * policy refuses, because the rolling 24h window is used up. Run it once with `--daily-limit` while the window
 * is exhausted; later runs keep the stored case, since the same call would be accepted after the window resets.
 * While the window is used up no valid open can be simulated, so the footprint and resources are copied from an
 * earlier successful open (deployments/session-guardrails.json) as Horizon stores it. The failure is raised in
 * the account's __check_auth, before the factory creates anything, so the borrowed channel key is never used.
 */
async function donorFromOnChainOpen(hash: string): Promise<rpc.Api.SimulateTransactionSuccessResponse> {
  const r = await fetch(`https://horizon-testnet.stellar.org/transactions/${hash}`);
  if (!r.ok) throw new Error(`Horizon returned ${r.status} for ${hash}`);
  const t = (await r.json()) as { successful: boolean; envelope_xdr: string };
  if (!t.successful) throw new Error("the donor transaction must be a successful open");
  const e = xdr.TransactionEnvelope.fromXDR(t.envelope_xdr, "base64");
  const ext = e.type === "envelopeTypeTx" ? e.v1.tx.ext : undefined;
  if (!ext || !("sorobanData" in ext)) throw new Error("donor transaction carries no soroban data");
  const data = ext.sorobanData as xdr.SorobanTransactionData;
  return { transactionData: { build: () => data }, minResourceFee: data.resourceFee.toString() } as unknown as rpc.Api.SimulateTransactionSuccessResponse;
}

async function dailyLimitCase(): Promise<unknown> {
  const amount = 5_000_000n;
  const open = openCall(env, amount, env.provider.publicKey());
  const session = JSON.parse(readFileSync("deployments/session-guardrails.json", "utf8")) as { openTx: string };
  const donor = await donorFromOnChainOpen(session.openTx);
  const sim = await simulationText(open);
  if (sim.accepted) throw new Error("the daily limit is not exhausted right now: the open was accepted by simulation, refusing to submit");
  const failed = await submitExpectedFailure(open, donor);
  return {
    name: "daily spending limit exhausted",
    attempt: `open(to=provider, ${amount}) with the 24h window used up`,
    ...(await decodeTx(failed.hash)),
    ...(await horizonView(failed.hash)),
    simulation: sim,
    simulationNote: `simulation at submit time, same arguments; footprint and resources copied from the successful open ${session.openTx}`,
  };
}

/**
 * Contract instances and code that nobody touches for about 7 days are archived on testnet. RPC simulation restores
 * them on its own, but the expected failures borrow a footprint instead, and a borrowed footprint that names an
 * archived entry fails before any contract runs. So restore those entries first, in a transaction of its own.
 */
async function restoreArchived(donor: rpc.Api.SimulateTransactionSuccessResponse): Promise<string | undefined> {
  const fp = donor.transactionData.build().resources.footprint;
  const found = await srv.getLedgerEntries(...fp.readOnly, ...fp.readWrite);
  const archived = found.entries
    .filter((e) => e.key.type === "contractData" || e.key.type === "contractCode")
    .filter((e) => (e.liveUntilLedgerSeq ?? 0) < found.latestLedger)
    .map((e) => e.key);
  if (archived.length === 0) return undefined;
  console.log(`restoring ${archived.length} archived ledger entries`);
  const tx = new TransactionBuilder(await srv.getAccount(env.issuer.publicKey()), { fee: "10000000", networkPassphrase: env.chain.passphrase })
    .setSorobanData(new SorobanDataBuilder().setReadWrite(archived).build())
    .addOperation(Operation.restoreFootprint({}))
    .setTimeout(120)
    .build();
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new Error(`restore simulation failed: ${sim.error}`);
  const final = rpc.assembleTransaction(tx, sim).build();
  final.sign(env.issuer);
  return (await sendAndWait(srv, final)).hash;
}

/** Reads `valid_until` of one context rule from the account contract (simulation only, nothing is submitted). */
async function ruleValidUntil(id: number): Promise<number> {
  const tx = new TransactionBuilder(new Account(env.issuer.publicKey(), "0"), { fee: "100", networkPassphrase: env.chain.passphrase })
    .addOperation(new Contract(env.accountId).call("get_context_rule", nativeToScVal(id, { type: "u32" })))
    .setTimeout(0)
    .build();
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error(`could not read context rule ${id}`);
  const rule = scValToNative(sim.result.retval) as { valid_until?: number };
  if (typeof rule.valid_until !== "number") throw new Error(`context rule ${id} has no expiry`);
  return rule.valid_until;
}

/**
 * Sixth case: the same kind of small, valid open that the agent key could make before, sent after the agent's rules
 * expired. OpenZeppelin checks the rule's `valid_until` first in __check_auth and throws UnvalidatedContext (3002),
 * before it verifies the signature or calls any policy. 3002 also covers a rule of the wrong type, so the stored case
 * records the on-chain `valid_until` of each rule next to the ledger that refused the call. The rule ids and the kind
 * of call are the ones the account accepted before expiry (see the donor open).
 */
const UNVALIDATED_CONTEXT = 3002;
const EXPIRY_CASE = "agent rule expired";

async function expiryCase(): Promise<unknown> {
  const ids = [env.rules.open, env.rules.token, env.rules.default];
  const validUntil: number[] = [];
  for (const id of ids) validUntil.push(await ruleValidUntil(id));
  const latest = (await srv.getLatestLedger()).sequence;
  if (validUntil.some((v) => v >= latest)) throw new Error(`the rules are still valid (until ${validUntil.join(", ")}; latest ledger ${latest}), refusing to submit`);

  const amount = 500_000n;
  const open = openCall(env, amount, env.provider.publicKey());
  const session = JSON.parse(readFileSync("deployments/session-guardrails.json", "utf8")) as { openTx: string };
  const donor = await donorFromOnChainOpen(session.openTx);
  const sim = await simulationText(open);
  if (sim.accepted) throw new Error("the open was accepted by simulation, refusing to submit");
  if (Number(sim.firstError?.errorCode) !== UNVALIDATED_CONTEXT) throw new Error(`expected error ${UNVALIDATED_CONTEXT} but simulation says: ${sim.simulateTransactionError}`);

  const restoreTx = await restoreArchived(donor);
  const failed = await submitExpectedFailure(open, donor);
  const decoded = await decodeTx(failed.hash);
  if (Number(decoded.firstError?.errorCode) !== UNVALIDATED_CONTEXT) throw new Error(`${failed.hash} failed, but not with ${UNVALIDATED_CONTEXT}: not storing it as proof of expiry`);
  return {
    name: EXPIRY_CASE,
    attempt: `open(to=provider, ${amount}) after the agent's rules expired`,
    ...decoded,
    ...(await horizonView(failed.hash)),
    expiry: { ruleIds: ids, validUntilOnChain: validUntil, refusedAtLedger: decoded.ledger },
    restoreTx,
    simulation: sim,
    simulationNote: `simulation at submit time, same arguments; footprint and resources copied from the successful open ${session.openTx}`,
  };
}

async function main(): Promise<void> {
  if (process.argv.includes("--expiry")) {
    const doc = JSON.parse(readFileSync("deployments/rejections.json", "utf8")) as { cases: { name: string }[] };
    if (doc.cases.length < 5) throw new Error("expected the five earlier cases in deployments/rejections.json");
    const sixth = (await expiryCase()) as { name: string; txHash: string };
    writeFileSync("deployments/rejections.json", JSON.stringify({ ...doc, cases: [...doc.cases.slice(0, 5), sixth] }, null, 2) + "\n");
    console.log(`stored the expiry case in deployments/rejections.json\n${sixth.txHash}`);
    return;
  }
  if (process.argv.includes("--daily-limit")) {
    const doc = JSON.parse(readFileSync("deployments/rejections.json", "utf8")) as { cases: unknown[] };
    const kept = doc.cases.slice(0, 4);
    const fifth = await dailyLimitCase();
    writeFileSync("deployments/rejections.json", JSON.stringify({ ...doc, cases: [...kept, fifth, ...doc.cases.slice(5)] }, null, 2) + "\n");
    console.log("appended the daily-limit case to deployments/rejections.json");
    return;
  }
  const attempts = rejectionAttempts(env, 5_000_000n, 20_000_000n);
  const hashes = dep.demo.rejections.map((r) => r.txHash);
  const out: unknown[] = [];

  // 1) Capture the already submitted transactions first: public RPC history is limited.
  for (let i = 0; i < hashes.length; i++) {
    const a = attempts[i];
    const rec = dep.demo.rejections[i];
    if (!a || !rec) continue;
    console.log(`decoding ${rec.txHash}`);
    out.push({ name: rec.name, attempt: rec.attempt, ...(await decodeTx(rec.txHash)), simulation: await simulationText(a.call), simulationNote: "re-simulated at capture time with equivalent arguments (a fresh random stranger for the allowlist case)" });
  }

  // 2) Fourth attempt: transfer by the agent key to a random address (submitted once, then reused).
  const fourth = attempts[3];
  const previous = existsSync("deployments/rejections.json")
    ? (JSON.parse(readFileSync("deployments/rejections.json", "utf8")) as { cases?: { txHash: string; attempt: string; name: string }[] }).cases?.[3]
    : undefined;
  if (fourth && previous && !process.argv.includes("--submit-new")) {
    console.log(`reusing the fourth attempt ${previous.txHash}`);
    out.push({ name: previous.name, attempt: previous.attempt, ...(await decodeTx(previous.txHash)), simulation: await simulationText(fourth.call) });
  } else if (fourth) {
    console.log("submitting the fourth attempt");
    const donor = await validOpenDonor(env, 5_000_000n);
    const failed = await submitExpectedFailure(fourth.call, donor);
    out.push({ name: fourth.name, attempt: fourth.attempt, ...(await decodeTx(failed.hash)), simulation: await simulationText(fourth.call) });
  }

  // Keep the stored daily-limit and expiry cases: they can only be produced while the limit is used up or the rules are expired.
  const stored = existsSync("deployments/rejections.json") ? (JSON.parse(readFileSync("deployments/rejections.json", "utf8")) as { cases?: unknown[] }).cases?.slice(4) : undefined;
  if (stored) out.push(...stored);

  const doc = {
    note: "Decoded from RPC getTransaction diagnostic events. thrownIn is the contract whose frame raised the first contract error; footprint was copied from a valid open simulation.",
    network: "testnet", capturedAt: new Date().toISOString(), cases: out,
  };
  writeFileSync("deployments/rejections.json", JSON.stringify(doc, null, 2) + "\n");
  console.log("wrote deployments/rejections.json");
}

main().catch((e: unknown) => {
  console.error("failed:", e instanceof Error ? e.message : e);
  process.exit(1);
});
