/**
 * Builds web/public/data/*.json from the public evidence in deployments/.
 * Nothing here reads .env; every value comes from files that are committed.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";

const read = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const OUT = "web/public/data";
const EXPERT = "https://stellar.expert/explorer/testnet";
const HORIZON = "https://horizon-testnet.stellar.org";

interface Testnet {
  token: { code: string; contractId: string; issuer: string };
  factory: { contractId: string };
  accounts: { provider: string; agent: string };
  demo: {
    coreLoop: { channelId: string; openTx: string; closeTx: string; tokensServed: number; ious: number; paidBaseUnits: string; at: string };
    guardrails: { accountId: string; channelId: string; openTx: string; closeTx: string; tokensServed: number; ious: number; paidBaseUnits: string; at: string };
  };
  smartAccount: {
    accountId: string; providerPolicy: string; spendingLimitPolicy: string; adminSigner: string; agentSigner: string;
    rules: Record<string, number>;
    limits: { dailyLimit: string; periodLedgers: number; perChannelCap: string; validUntilLedger: number };
  };
}
interface RejectionCase {
  name: string; attempt: string; txHash: string; ledger: number;
  firstError: { thrownIn: string; contract: string; errorType: string; errorCode: number };
  errors: { thrownIn: string; errorType: string; errorCode: number }[];
  callSequence: string[];
  simulation: { simulateTransactionError?: string };
}
interface Rejections { capturedAt: string; cases: RejectionCase[] }

const t = read<Testnet>("deployments/testnet.json");
const rej = read<Rejections>("deployments/rejections.json");
const session = read<Record<string, unknown>>("deployments/session-guardrails.json");

const MEANING: Record<number, string> = {
  4304: "provider is not on the approved list",
  4305: "deposit is above the per-channel cap",
  4308: "transfer is not the deposit of an approved open",
  3221: "a valid open (approved provider, under the cap) is refused because the 3 TUSD per 24 h spending limit is used up",
};

mkdirSync(OUT, { recursive: true });
const write = (name: string, data: unknown): void => writeFileSync(`${OUT}/${name}`, JSON.stringify(data, null, 1) + "\n");

write("session.json", {
  ...session,
  openTxUrl: `${EXPERT}/tx/${String(session.openTx)}`,
  closeTxUrl: `${EXPERT}/tx/${String(session.closeTx)}`,
  channelUrl: `${EXPERT}/contract/${String(session.channelId)}`,
});

write("deployments.json", {
  network: "testnet",
  token: { code: t.token.code, contractId: t.token.contractId },
  factory: t.factory.contractId,
  smartAccount: t.smartAccount.accountId,
  providerPolicy: t.smartAccount.providerPolicy,
  spendingLimitPolicy: t.smartAccount.spendingLimitPolicy,
  explorer: EXPERT,
});

write("guardrails.json", {
  network: "testnet",
  smartAccount: t.smartAccount.accountId,
  providerPolicy: t.smartAccount.providerPolicy,
  limits: [
    { id: "allowlist", label: "Approved providers only", detail: "open() to any other provider is refused (error 4304).", proven: true },
    { id: "cap", label: "Per-channel deposit cap", detail: `Deposits above ${Number(t.smartAccount.limits.perChannelCap) / 1e7} TUSD are refused (error 4305).`, proven: true },
    { id: "transfer", label: "No direct transfers", detail: "The agent key cannot move TUSD except as the deposit of an approved open (error 4308).", proven: true },
    { id: "daily", label: "Daily spending limit", detail: `${Number(t.smartAccount.limits.dailyLimit) / 1e7} TUSD per ${t.smartAccount.limits.periodLedgers} ledgers (about 24 h), OpenZeppelin spending-limit policy. An open that would exceed it is refused (error 3221).`, proven: true },
    { id: "expiry", label: "Rule expiry", detail: `Agent rule valid until ledger ${t.smartAccount.limits.validUntilLedger}.`, proven: false },
  ],
  rejections: rej.cases.map((c) => ({
    name: c.name,
    attempt: c.attempt,
    txHash: c.txHash,
    ledger: c.ledger,
    horizonUrl: `${HORIZON}/transactions/${c.txHash}`,
    expertUrl: `${EXPERT}/tx/${c.txHash}`,
    errorCode: c.firstError.errorCode,
    meaning: MEANING[c.firstError.errorCode] ?? "rejected by policy",
    thrownIn: c.firstError.thrownIn,
    policyContract: c.firstError.contract,
    eventSummary: `first contract error ${c.firstError.errorCode} in ${c.firstError.thrownIn}; ${c.errors.length} error events; calls: ${c.callSequence.slice(0, 4).join(" > ")} ...`,
    simulation: c.simulation.simulateTransactionError ?? null,
  })),
  capturedAt: rej.capturedAt,
});

// Replay sources for the meter. The Groq recording is optional and only offered if it exists and its transactions are recorded.
const sources: { id: string; label: string; file: string; command: string; spender: string }[] = [
  { id: "mock", label: "Mock", file: "session.json", command: "pnpm demo:guardrails", spender: "policy-limited smart account" },
];
if (existsSync("deployments/session-groq.json") && existsSync("deployments/session-groq-chain.json")) {
  const g = read<Record<string, unknown>>("deployments/session-groq.json");
  const chain = read<{ openTx: { hash: string }; closeTx: { hash: string }; channelId: string }>("deployments/session-groq-chain.json");
  write("session-groq.json", {
    ...g,
    openTxUrl: `${EXPERT}/tx/${chain.openTx.hash}`,
    closeTxUrl: `${EXPERT}/tx/${chain.closeTx.hash}`,
    channelUrl: `${EXPERT}/contract/${chain.channelId}`,
  });
  sources.push({ id: "groq", label: "Groq (recorded)", file: "session-groq.json", command: "pnpm demo:groq", spender: String(g["spender"] ?? "policy-limited smart account") });
}
write("sources.json", sources);

const sessions = [
  { label: "Session spent from the policy-limited smart account (the one replayed in the meter)", ...t.demo.guardrails, spender: "smart account" as const },
  { label: "Session from a plain funded account (no guardrails)", ...t.demo.coreLoop, spender: "account" as const },
].map((s) => ({
  label: s.label, spender: s.spender, at: s.at, channelId: s.channelId, tokens: s.tokensServed, ious: s.ious,
  paidBaseUnits: s.paidBaseUnits, paidTusd: (Number(s.paidBaseUnits) / 1e7).toFixed(7),
  openTx: s.openTx, closeTx: s.closeTx,
  openUrl: `${EXPERT}/tx/${s.openTx}`, closeUrl: `${EXPERT}/tx/${s.closeTx}`,
}));
write("receipts.json", { network: "testnet", sessions });
console.log(`wrote ${OUT}/{session,deployments,guardrails,receipts}.json`);
