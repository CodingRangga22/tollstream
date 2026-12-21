/**
 * Milestone 2 setup: deploys the provider-policy and an OZ smart account (admin + agent Ed25519 signers),
 * creates three context rules for the agent signer and funds the account with TUSD.
 *
 *   rule 1  CallContract(factory)  provider-policy                    (authorizes `open`)
 *   rule 2  CallContract(token)    spending-limit + provider-policy   (authorizes the deposit transfer)
 *   rule 3  Default                provider-policy                    (authorizes the channel constructor)
 *
 * All three expire together. Secrets go to the git-ignored .env, public IDs to deployments/testnet.json.
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Address, Keypair, Operation, hash, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { Ed25519Signer, createEd25519Signer } from "smart-account-kit";
import { addr, contractLink, i128, invoke, submit } from "../sdk/src/chain.js";
import { loadEnv, loadDotEnv } from "../sdk/src/env.js";
import {
  ACCOUNT_WASM_HASH, ED25519_VERIFIER, SPENDING_LIMIT_WASM_HASH, submitAsAccount,
} from "../sdk/src/smart-account.js";

const POLICY_WASM = "contracts/provider-policy/target/wasm32v1-none/release/provider_policy.wasm";
const DAILY_LIMIT = 30_000_000n; // 3 TUSD per day
const PERIOD_LEDGERS = 17_280; // about one day
const PER_CHANNEL_CAP = 10_000_000n; // 1 TUSD
const RULE_LIFETIME_LEDGERS = 120_960; // about 7 days
const log = (m: string): void => console.log(`[setup-account] ${m}`);

const sym = (s: string): xdr.ScVal => xdr.ScVal.scvSymbol(s);
const entry = (k: string, v: xdr.ScVal): xdr.ScMapEntry => new xdr.ScMapEntry({ key: sym(k), val: v });
const struct = (fields: Record<string, xdr.ScVal>): xdr.ScVal =>
  xdr.ScVal.scvMap(Object.keys(fields).sort().map((k) => entry(k, fields[k] as xdr.ScVal)));
const vec = (items: xdr.ScVal[]): xdr.ScVal => xdr.ScVal.scvVec(items);
const u32 = (n: number): xdr.ScVal => nativeToScVal(n, { type: "u32" });

/** Map<Address, Val>, sorted by contract id as the host requires. */
function addressMap(items: [string, xdr.ScVal][]): xdr.ScVal {
  const sorted = [...items].sort((a, b) => Buffer.from(Address.fromString(a[0]).toBuffer()).compare(Buffer.from(Address.fromString(b[0]).toBuffer())));
  return xdr.ScVal.scvMap(sorted.map(([a, v]) => new xdr.ScMapEntry({ key: addr(a), val: v })));
}

async function main(): Promise<void> {
  const env = loadEnv();
  const vars = loadDotEnv();
  const srv = new rpc.Server(env.chain.rpcUrl);
  const fresh = (name: string): Keypair => (vars[name] ? Keypair.fromSecret(vars[name]) : Keypair.random());
  const admin = fresh("ADMIN_SIGNER_SECRET");
  const agentSigner = fresh("AGENT_SIGNER_SECRET");

  if (!existsSync(POLICY_WASM)) {
    log("building provider-policy");
    execSync("stellar contract build", { cwd: "contracts/provider-policy", stdio: "inherit" });
  }
  const policyWasm = readFileSync(POLICY_WASM);
  const txs: Record<string, string> = {};

  log("uploading and deploying provider-policy");
  txs.uploadPolicy = (await submit(env.chain, env.issuer, Operation.uploadContractWasm({ wasm: policyWasm }))).hash;
  const dp = await submit(env.chain, env.issuer, Operation.createCustomContract({
    address: new Address(env.issuer.publicKey()), wasmHash: Buffer.from(hash(policyWasm)), constructorArgs: [],
  }));
  const providerPolicy = Address.fromScVal(dp.returnValue!).toString();
  txs.deployPolicy = dp.hash;

  log("deploying a spending-limit policy instance (OZ v0.8.0 wasm)");
  const ds = await submit(env.chain, env.issuer, Operation.createCustomContract({
    address: new Address(env.issuer.publicKey()), wasmHash: Buffer.from(SPENDING_LIMIT_WASM_HASH, "hex"), constructorArgs: [],
  }));
  const spendingLimit = Address.fromScVal(ds.returnValue!).toString();
  txs.deploySpendingLimit = ds.hash;

  log("deploying the smart account (admin signer on the default rule)");
  const adminSigner = createEd25519Signer(ED25519_VERIFIER, Buffer.from(admin.rawPublicKey()));
  const agentContractSigner = createEd25519Signer(ED25519_VERIFIER, Buffer.from(agentSigner.rawPublicKey()));
  const { signerToScVal } = (await import(new URL("./kit/auth-payload.js", import.meta.resolve("smart-account-kit")).href)) as { signerToScVal(s: unknown): xdr.ScVal };
  const da = await submit(env.chain, env.issuer, Operation.createCustomContract({
    address: new Address(env.issuer.publicKey()),
    wasmHash: Buffer.from(ACCOUNT_WASM_HASH, "hex"),
    constructorArgs: [vec([signerToScVal(adminSigner)]), xdr.ScVal.scvMap([])],
  }));
  const account = Address.fromScVal(da.returnValue!).toString();
  txs.deployAccount = da.hash;

  log("funding the smart account with 5 TUSD from the agent's classic account");
  txs.fundAccount = (await submit(env.chain, env.agent, invoke(env.tokenId, "transfer", [addr(env.agent.publicKey()), addr(account), i128(50_000_000n)]))).hash;

  const latest = (await srv.getLatestLedger()).sequence;
  const validUntil = latest + RULE_LIFETIME_LEDGERS;
  const providerParams = struct({
    factory: addr(env.factoryId),
    max_per_channel: i128(PER_CHANNEL_CAP),
    providers: vec([addr(env.provider.publicKey())]),
    token: addr(env.tokenId),
  });
  const limitParams = struct({ period_ledgers: u32(PERIOD_LEDGERS), spending_limit: i128(DAILY_LIMIT) });
  const adminSignerKit = Ed25519Signer.fromSecret(admin.secret(), ED25519_VERIFIER);
  const addRule = async (contextType: xdr.ScVal, name: string, policies: [string, xdr.ScVal][]): Promise<number> => {
    const res = await submitAsAccount({
      cfg: env.chain, accountId: account, feePayer: env.issuer, signer: adminSignerKit,
      contract: account, method: "add_context_rule",
      args: [contextType, xdr.ScVal.scvString(name), u32(validUntil), vec([signerToScVal(agentContractSigner)]), addressMap(policies)],
      ruleIds: (ctx) => ctx.map(() => 0),
    });
    txs[`addRule_${name}`] = res.hash;
    const rule = scValToNative(res.returnValue as xdr.ScVal) as { id: number };
    log(`rule "${name}" -> id ${rule.id} (tx ${res.hash})`);
    return rule.id;
  };
  const callContract = (a: string): xdr.ScVal => vec([sym("CallContract"), addr(a)]);

  log("adding the agent's context rules (admin-signed)");
  const ruleOpen = await addRule(callContract(env.factoryId), "agent-open", [[providerPolicy, providerParams]]);
  const ruleToken = await addRule(callContract(env.tokenId), "agent-deposit", [[spendingLimit, limitParams], [providerPolicy, providerParams]]);
  const ruleDefault = await addRule(vec([sym("Default")]), "agent-constructor", [[providerPolicy, providerParams]]);

  const envText = readFileSync(".env", "utf8").replace(/\n+$/, "\n");
  const extra = {
    ADMIN_SIGNER_SECRET: admin.secret(), AGENT_SIGNER_SECRET: agentSigner.secret(),
    ACCOUNT_ID: account, PROVIDER_POLICY_ID: providerPolicy, SPENDING_LIMIT_POLICY_ID: spendingLimit,
    RULE_OPEN: String(ruleOpen), RULE_TOKEN: String(ruleToken), RULE_DEFAULT: String(ruleDefault),
    RULES_VALID_UNTIL_LEDGER: String(validUntil),
  };
  const kept = envText.split("\n").filter((l) => l && !Object.keys(extra).some((k) => l.startsWith(`${k}=`)));
  writeFileSync(".env", [...kept, ...Object.entries(extra).map(([k, v]) => `${k}=${v}`), ""].join("\n"));

  const file = "deployments/testnet.json";
  const dep = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  dep.smartAccount = {
    accountId: account,
    accountWasmHash: ACCOUNT_WASM_HASH,
    ed25519Verifier: ED25519_VERIFIER,
    providerPolicy, spendingLimitPolicy: spendingLimit,
    adminSigner: admin.publicKey(), agentSigner: agentSigner.publicKey(),
    rules: { open: ruleOpen, token: ruleToken, default: ruleDefault },
    limits: { dailyLimit: DAILY_LIMIT.toString(), periodLedgers: PERIOD_LEDGERS, perChannelCap: PER_CHANNEL_CAP.toString(), validUntilLedger: validUntil },
    setupTxs: txs,
  };
  writeFileSync(file, JSON.stringify(dep, null, 2) + "\n");
  log(`account ${contractLink(account)}`);
  log(`provider-policy ${contractLink(providerPolicy)}`);
  log("done. Secrets written to .env (git-ignored); IDs to deployments/testnet.json.");
}

main().catch((e: unknown) => {
  console.error("[setup-account] failed:", e instanceof Error ? e.message : e);
  process.exit(1);
});
