/**
 * Calls made *as* an OpenZeppelin smart account (stellar-accounts v0.8.0) whose signers are
 * Ed25519 keys behind the Ed25519 verifier contract.
 *
 * Smart Account Kit's public headless helper (`signAuthEntryWithSigners`) refuses account mutations by
 * design, and we need those for the admin setup script, so we use the kit's exported digest helpers and
 * its auth-payload writer (loaded by file path because the package does not export that module).
 */
import {
  Address, Keypair, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr,
} from "@stellar/stellar-sdk";
import {
  Ed25519Signer, KNOWN_AUTH_DIGEST_SCHEMES, computeEntryAuthDigest, type ContractSigner,
} from "smart-account-kit";
import { TollstreamError, type ChainConfig } from "./chain.js";

interface AuthPayload { context_rule_ids: number[]; signers: unknown }
interface KitInternals {
  readAuthPayload(sig: xdr.ScVal): AuthPayload;
  writeAuthPayload(p: AuthPayload): xdr.ScVal;
  upsertAuthPayloadSigner(p: AuthPayload, signer: ContractSigner, sig: Uint8Array): void;
  getAddressCredentials(c: xdr.SorobanCredentials): { signatureExpirationLedger: number; signature: xdr.ScVal };
  withUpdatedAddressCredentials(
    e: xdr.SorobanAuthorizationEntry,
    u: { signatureExpirationLedger: number; signature: xdr.ScVal },
  ): xdr.SorobanAuthorizationEntry;
  getAuthEntryAddress(e: xdr.SorobanAuthorizationEntry): string;
  signerToScVal(s: ContractSigner): xdr.ScVal;
}

let internals: KitInternals | undefined;
async function kit(): Promise<KitInternals> {
  if (!internals) {
    const index = import.meta.resolve("smart-account-kit");
    internals = (await import(new URL("./kit/auth-payload.js", index).href)) as KitInternals;
  }
  return internals;
}

/** Account wasm built from OpenZeppelin stellar-accounts v0.8.0 (uploaded to testnet by the kit authors). */
export const ACCOUNT_WASM_HASH = "c514d35ea67eaea9bfc1fb3327854c0c06111bc1ddebd4fe217c504c1004b9e1";
/** OZ v0.8.0 spending-limit policy wasm (uploaded to testnet by the kit authors). */
export const SPENDING_LIMIT_WASM_HASH = "9bc17db0a804d6c82231a268c43bac1413650ea92cac0022e0d0a3b66ddc8189";
/** Ed25519 verifier deployed by the kit authors on testnet. */
export const ED25519_VERIFIER = "CAAVTMCBXEIBPR64EAASKFXERVPYFZA2JYP5A3BG6PESWEFUJX5IHKN4";

export interface InvocationContext { contract: string; fn: string }

/** Pre-order list of the contracts/functions an auth entry authorizes (the contexts __check_auth sees). */
export function contextsOf(entry: xdr.SorobanAuthorizationEntry): InvocationContext[] {
  const out: InvocationContext[] = [];
  const walk = (inv: xdr.SorobanAuthorizedInvocation): void => {
    const f = inv.function;
    if (f.type === "sorobanAuthorizedFunctionTypeContractFn") {
      out.push({ contract: Address.fromScAddress(f.contractFn.contractAddress).toString(), fn: f.contractFn.functionName.toString() });
    }
    inv.subInvocations.forEach(walk);
  };
  walk(entry.rootInvocation);
  return out;
}

export interface AccountCall {
  cfg: ChainConfig;
  accountId: string;
  /** Pays fees and is the transaction source (a smart account cannot be a source). */
  feePayer: Keypair;
  signer: Ed25519Signer;
  contract: string;
  method: string;
  args: xdr.ScVal[];
  /** Which context rule authorizes each context. Receives the pre-order context list. */
  ruleIds: (contexts: InvocationContext[]) => number[];
}

export interface SubmitResult { hash: string; returnValue?: xdr.ScVal }

async function signEntries(call: AccountCall, auth: xdr.SorobanAuthorizationEntry[], expiration: number) {
  const k = await kit();
  const scheme = KNOWN_AUTH_DIGEST_SCHEMES[ACCOUNT_WASM_HASH];
  if (!scheme) throw new TollstreamError("kit does not know the auth digest scheme of the account wasm");
  return Promise.all(auth.map(async (entry) => {
    if (entry.credentials.type === "sorobanCredentialsSourceAccount") return entry;
    if (k.getAuthEntryAddress(entry) !== call.accountId) return entry;
    const ruleIds = call.ruleIds(contextsOf(entry));
    const creds = k.getAddressCredentials(entry.credentials);
    const payload = k.readAuthPayload(creds.signature);
    const { authDigest } = computeEntryAuthDigest(call.cfg.passphrase, entry, expiration, ruleIds, scheme);
    k.upsertAuthPayloadSigner(payload, call.signer.signer, call.signer.signAuthDigest(authDigest));
    payload.context_rule_ids = ruleIds;
    return k.withUpdatedAddressCredentials(entry, { signatureExpirationLedger: expiration, signature: k.writeAuthPayload(payload) });
  }));
}

async function buildTx(call: AccountCall, srv: rpc.Server, auth?: xdr.SorobanAuthorizationEntry[]) {
  const account = await srv.getAccount(call.feePayer.publicKey());
  return new TransactionBuilder(account, { fee: "10000000", networkPassphrase: call.cfg.passphrase })
    .addOperation(Operation.invokeContractFunction({ contract: call.contract, function: call.method, args: call.args, auth }))
    .setTimeout(120)
    .build();
}

/** Records the auth tree, signs it as the account, re-simulates with enforcement, submits. */
export async function prepareAccountCall(call: AccountCall) {
  const srv = new rpc.Server(call.cfg.rpcUrl);
  const recorded = await srv.simulateTransaction(await buildTx(call, srv));
  if (rpc.Api.isSimulationError(recorded)) throw new TollstreamError(`simulation failed: ${recorded.error}`);
  const expiration = (await srv.getLatestLedger()).sequence + 200;
  const signed = await signEntries(call, recorded.result?.auth ?? [], expiration);
  const tx = await buildTx(call, srv, signed);
  return { srv, tx, signed };
}

/** Normal path: the policies must accept, otherwise this throws with the rejection reason. */
export async function submitAsAccount(call: AccountCall): Promise<SubmitResult> {
  const { srv, tx } = await prepareAccountCall(call);
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    const events = json((sim.events ?? []).map(describeEvent));
    throw new PolicyRejection(`${sim.error} ${events}`);
  }
  const final = rpc.assembleTransaction(tx, sim).build();
  final.sign(call.feePayer);
  return sendAndWait(srv, final);
}

export class PolicyRejection extends TollstreamError {
  constructor(readonly raw: string) {
    super(`rejected by the smart account: ${explainError(raw)}`, raw);
    this.name = "PolicyRejection";
  }
}

/** Matches both `Error(Contract, #N)` text and decoded diagnostic events. */
const CONTRACT_ERROR = /Error\(Contract, #(\d+)\)|"type":"contract","code":(\d+)/;

const ERROR_NAMES: Record<string, string> = {
  "3002": "the selected context rule does not validate (expired, or wrong target)",
  "4300": "provider-policy not installed on this rule",
  "4302": "no authenticated signer",
  "4303": "function not allowed by the agent's rules",
  "4304": "provider is not on the approved list",
  "4305": "deposit is above the per-channel cap",
  "4306": "token is not the approved token",
  "4307": "funder is not the smart account",
  "4308": "transfer is not the deposit of an approved open",
  "4311": "wrong target contract",
  "3220": "spending limit exceeded",
  "3221": "spending limit exceeded",
};

/** Turns `Error(Contract, #4304)` in a diagnostic string into a readable reason. */
export function explainError(raw: string): string {
  const m = CONTRACT_ERROR.exec(raw);
  const code = m?.[1] ?? m?.[2];
  const name = code ? ERROR_NAMES[code] : undefined;
  return code ? `${name ?? "contract error"} (code ${code})` : raw.slice(0, 200);
}

export async function sendAndWait(srv: rpc.Server, tx: ReturnType<TransactionBuilder["build"]>): Promise<SubmitResult> {
  const sent = await srv.sendTransaction(tx);
  if (sent.status === "ERROR") throw new TollstreamError("transaction rejected by RPC", sent.errorResult?.toXDR("base64"));
  const done = await srv.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status !== "SUCCESS") throw new TollstreamError(`transaction ${sent.hash} ended with ${done.status}`);
  return { hash: sent.hash, returnValue: done.returnValue };
}

export interface FailedOnChain {
  hash: string;
  status: string;
  /** Contract error codes found in the transaction's diagnostic events. */
  contractErrors: string[];
  reason: string;
}

/**
 * Submits a call that the policies are expected to reject, so the rejection becomes a real on-chain
 * (failed) transaction. RPC simulation would refuse it, so resources come from `donor`, a simulation of
 * a valid call that touches the same ledger keys; `extraReadWrite` adds keys the bad call needs.
 */
export async function submitExpectedFailure(
  call: AccountCall,
  donor: rpc.Api.SimulateTransactionSuccessResponse,
  extraReadWrite: xdr.LedgerKey[] = [],
): Promise<FailedOnChain> {
  const { srv, tx } = await prepareAccountCall(call);
  const data = donor.transactionData.build();
  const fp = data.resources.footprint;
  const widened = new xdr.SorobanTransactionData({
    ext: data.ext,
    resourceFee: data.resourceFee,
    resources: new xdr.SorobanResources({
      footprint: new xdr.LedgerFootprint({ readOnly: fp.readOnly, readWrite: [...fp.readWrite, ...extraReadWrite] }),
      instructions: data.resources.instructions,
      diskReadBytes: data.resources.diskReadBytes,
      writeBytes: data.resources.writeBytes,
    }),
  });
  const fee = (BigInt(donor.minResourceFee) * 2n + 1_000_000n).toString();
  const final = TransactionBuilder.cloneFrom(tx, { fee, sorobanData: widened, networkPassphrase: call.cfg.passphrase }).build();
  final.sign(call.feePayer);
  const sent = await srv.sendTransaction(final);
  if (sent.status === "ERROR") throw new TollstreamError("RPC refused the transaction before it reached a ledger", sent.errorResult?.toXDR("base64"));
  const done = await srv.pollTransaction(sent.hash, { attempts: 40 });
  if (done.status === "SUCCESS") throw new TollstreamError(`expected a rejection but ${sent.hash} succeeded`);
  const diagnostics = json((done as { diagnosticEventsXdr?: unknown[] }).diagnosticEventsXdr?.map(describeEvent) ?? []);
  const codes = [...diagnostics.matchAll(new RegExp(CONTRACT_ERROR.source, "g"))].map((m) => m[1] ?? m[2] ?? "");
  return { hash: sent.hash, status: done.status, contractErrors: [...new Set(codes)], reason: explainError(diagnostics) };
}

const json = (v: unknown): string => JSON.stringify(v, (_k, x: unknown) => (typeof x === "bigint" ? x.toString() : x));

function describeEvent(ev: unknown): unknown {
  try {
    const e = ev as xdr.DiagnosticEvent;
    const body = e.event.body.v0;
    return { topics: body.topics.map((t) => scValToNative(t)), data: safeNative(body.data) };
  } catch {
    return String(ev);
  }
}
function safeNative(v: xdr.ScVal): unknown {
  try { return scValToNative(v); } catch { return v.type; }
}

export { nativeToScVal };
