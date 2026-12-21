import {
  Address,
  Contract,
  Keypair,
  Operation,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
  xdr,
  type Transaction,
} from "@stellar/stellar-sdk";

export const TESTNET_PASSPHRASE = "Test SDF Network ; September 2015";
export const TESTNET_RPC = "https://soroban-testnet.stellar.org";
export const EXPLORER = "https://stellar.expert/explorer/testnet";

export const txLink = (hash: string): string => `${EXPLORER}/tx/${hash}`;
export const contractLink = (id: string): string => `${EXPLORER}/contract/${id}`;

export interface ChainConfig {
  rpcUrl: string;
  passphrase: string;
}

export const defaultChain: ChainConfig = { rpcUrl: TESTNET_RPC, passphrase: TESTNET_PASSPHRASE };

export class TollstreamError extends Error {
  constructor(message: string, readonly detail?: unknown) {
    super(message);
    this.name = "TollstreamError";
  }
}

export function server(cfg: ChainConfig): rpc.Server {
  return new rpc.Server(cfg.rpcUrl);
}

/** Simulates, signs and submits a one-operation transaction, then waits for it. */
export async function submit(
  cfg: ChainConfig,
  source: Keypair,
  op: xdr.Operation,
  extraSigners: Keypair[] = [],
): Promise<{ hash: string; returnValue?: xdr.ScVal }> {
  const srv = server(cfg);
  const account = await srv.getAccount(source.publicKey());
  const built = new TransactionBuilder(account, { fee: "1000000", networkPassphrase: cfg.passphrase })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const prepared = await srv.prepareTransaction(built);
  prepared.sign(source, ...extraSigners);
  return send(srv, prepared);
}

async function send(srv: rpc.Server, tx: Transaction): Promise<{ hash: string; returnValue?: xdr.ScVal }> {
  const sent = await srv.sendTransaction(tx);
  if (sent.status === "ERROR") throw new TollstreamError("transaction rejected by RPC", sent.errorResult?.toXDR("base64"));
  const done = await srv.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new TollstreamError(`transaction ${sent.hash} ended with ${done.status}`);
  return { hash: sent.hash, returnValue: done.returnValue };
}

/** Read-only contract call via simulation. */
export async function view(
  cfg: ChainConfig,
  source: string,
  contractId: string,
  method: string,
  args: xdr.ScVal[] = [],
): Promise<unknown> {
  const srv = server(cfg);
  const account = await srv.getAccount(source);
  const tx = new TransactionBuilder(account, { fee: "100", networkPassphrase: cfg.passphrase })
    .addOperation(new Contract(contractId).call(method, ...args))
    .setTimeout(60)
    .build();
  const sim = await srv.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) throw new TollstreamError(`simulation of ${method} failed: ${sim.error}`);
  const retval = sim.result?.retval;
  return retval === undefined ? undefined : scValToNative(retval);
}

export const addr = (a: string): xdr.ScVal => new Address(a).toScVal();
export const i128 = (n: bigint): xdr.ScVal => nativeToScVal(n, { type: "i128" });
export const u32 = (n: number): xdr.ScVal => nativeToScVal(n, { type: "u32" });
export const bytes = (b: Buffer | Uint8Array): xdr.ScVal => xdr.ScVal.scvBytes(Buffer.from(b));

export function invoke(contractId: string, method: string, args: xdr.ScVal[]): xdr.Operation {
  return new Contract(contractId).call(method, ...args);
}

export { Operation };

export async function friendbot(publicKey: string): Promise<void> {
  const res = await fetch(`https://friendbot.stellar.org/?addr=${encodeURIComponent(publicKey)}`);
  if (!res.ok && res.status !== 400) throw new TollstreamError(`friendbot failed (${res.status})`);
}
