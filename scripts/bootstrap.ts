/**
 * Testnet bootstrap: generates demo keys, funds them with friendbot, issues the TUSD test asset,
 * deploys its Stellar Asset Contract, uploads the channel wasm and deploys the channel factory.
 * Writes secrets to the git-ignored .env and public IDs/hashes to deployments/testnet.json.
 * Secrets are never printed.
 */
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { Address, Asset, Keypair, Operation, TransactionBuilder, hash, rpc, xdr } from "@stellar/stellar-sdk";
import {
  TESTNET_PASSPHRASE, TESTNET_RPC, contractLink, defaultChain, friendbot, submit, txLink, TollstreamError,
} from "../sdk/src/chain.js";
import { loadDotEnv } from "../sdk/src/env.js";

const WASM_DIR = "target/wasm32v1-none/release";
const log = (m: string): void => console.log(`[bootstrap] ${m}`);

async function classic(source: Keypair, ops: ReturnType<typeof Operation.payment>[]): Promise<string> {
  const srv = new rpc.Server(TESTNET_RPC);
  const acct = await srv.getAccount(source.publicKey());
  const b = new TransactionBuilder(acct, { fee: "10000", networkPassphrase: TESTNET_PASSPHRASE }).setTimeout(120);
  ops.forEach((o) => b.addOperation(o));
  const tx = b.build();
  tx.sign(source);
  const sent = await srv.sendTransaction(tx);
  if (sent.status === "ERROR") throw new TollstreamError("classic tx rejected", sent.errorResult?.toXDR("base64"));
  const done = await srv.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new TollstreamError(`classic tx ${sent.hash} ${done.status}`);
  return sent.hash;
}

async function main(): Promise<void> {
  const existing = loadDotEnv();
  const kp = (name: string): Keypair =>
    existing[name] ? Keypair.fromSecret(existing[name]) : Keypair.random();
  const issuer = kp("ISSUER_SECRET");
  const provider = kp("PROVIDER_SECRET");
  const agent = kp("AGENT_SECRET");
  const commitment = kp("COMMITMENT_SECRET");

  log("funding demo accounts with friendbot (testnet, free)");
  for (const k of [issuer, provider, agent]) await friendbot(k.publicKey());

  const tusd = new Asset("TUSD", issuer.publicKey());
  const txs: Record<string, string> = {};
  log("issuing TUSD and opening trustlines");
  txs.trustlines = await classic(provider, [Operation.changeTrust({ asset: tusd })]);
  await classic(agent, [Operation.changeTrust({ asset: tusd })]);
  txs.mintToAgent = await classic(issuer, [
    Operation.payment({ destination: agent.publicKey(), asset: tusd, amount: "10000" }),
  ]);

  log("deploying TUSD Stellar Asset Contract");
  const sac = await submit(defaultChain, issuer, Operation.createStellarAssetContract({ asset: tusd }));
  const tokenId = Address.fromScVal(sac.returnValue!).toString();
  txs.deployToken = sac.hash;

  if (!existsSync(`${WASM_DIR}/channel.wasm`)) {
    log("building contracts");
    execSync("stellar contract build", { stdio: "inherit" });
  }
  const channelWasm = readFileSync(`${WASM_DIR}/channel.wasm`);
  const factoryWasm = readFileSync(`${WASM_DIR}/channel_factory.wasm`);

  log("uploading channel wasm");
  const up = await submit(defaultChain, issuer, Operation.uploadContractWasm({ wasm: channelWasm }));
  txs.uploadChannelWasm = up.hash;
  const channelWasmHash = Buffer.from(hash(channelWasm)).toString("hex");

  log("deploying channel factory");
  const factoryWasmHash = Buffer.from(hash(factoryWasm));
  const upF = await submit(defaultChain, issuer, Operation.uploadContractWasm({ wasm: factoryWasm }));
  txs.uploadFactoryWasm = upF.hash;
  const dep = await submit(
    defaultChain,
    issuer,
    Operation.createCustomContract({
      address: new Address(issuer.publicKey()),
      wasmHash: factoryWasmHash,
      constructorArgs: [new Address(issuer.publicKey()).toScVal(), xdr.ScVal.scvBytes(Buffer.from(channelWasmHash, "hex"))],
    }),
  );
  const factoryId = Address.fromScVal(dep.returnValue!).toString();
  txs.deployFactory = dep.hash;

  writeFileSync(
    ".env",
    [
      `STELLAR_RPC_URL=${TESTNET_RPC}`,
      `STELLAR_NETWORK_PASSPHRASE=${TESTNET_PASSPHRASE}`,
      `ISSUER_SECRET=${issuer.secret()}`,
      `PROVIDER_SECRET=${provider.secret()}`,
      `AGENT_SECRET=${agent.secret()}`,
      `COMMITMENT_SECRET=${commitment.secret()}`,
      `TOKEN_CONTRACT_ID=${tokenId}`,
      `FACTORY_CONTRACT_ID=${factoryId}`,
      `GATEWAY_PORT=8787`,
      `GATEWAY_DB=./gateway.db`,
      `MODEL_PROVIDER=mock`,
      `GROQ_API_KEY=`,
      "",
    ].join("\n"),
  );

  mkdirSync("deployments", { recursive: true });
  const prev = existsSync("deployments/testnet.json")
    ? (JSON.parse(readFileSync("deployments/testnet.json", "utf8")) as { demo?: unknown })
    : {};
  writeFileSync(
    "deployments/testnet.json",
    JSON.stringify(
      {
        network: "testnet",
        note: "Unaudited. Testnet only. Public data only; secrets live in the git-ignored .env.",
        token: { code: "TUSD", issuer: issuer.publicKey(), contractId: tokenId },
        factory: { contractId: factoryId, channelWasmHash },
        accounts: { provider: provider.publicKey(), agent: agent.publicKey(), commitmentKey: commitment.publicKey() },
        bootstrapTxs: txs,
        demo: prev.demo ?? null,
      },
      null,
      2,
    ) + "\n",
  );

  log(`token   ${contractLink(tokenId)}`);
  log(`factory ${contractLink(factoryId)}`);
  log(`deploy  ${txLink(txs.deployFactory!)}`);
  log("done. .env written (git-ignored), deployments/testnet.json updated.");
}

main().catch((e: unknown) => {
  console.error("[bootstrap] failed:", e instanceof Error ? e.message : e);
  process.exit(1);
});
