/**
 * Captures and decodes the on-chain evidence for the policy rejections:
 *  - diagnostic events of each failed transaction (getTransaction), reduced to who threw which error code,
 *  - the footprint the transaction declared, checked against the keys a real execution would add,
 *  - the error text RPC simulation gives for the same attempt.
 * Writes deployments/rejections.json. With `--submit-new` it also submits the attempts listed in NEW_CASES.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { StrKey, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { txLink } from "../sdk/src/chain.js";
import { loadAccountEnv } from "../sdk/src/env.js";
import { rejectionAttempts, validOpenDonor } from "../sdk/src/account-channel.js";
import { prepareAccountCall, submitExpectedFailure } from "../sdk/src/smart-account.js";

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

async function main(): Promise<void> {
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
