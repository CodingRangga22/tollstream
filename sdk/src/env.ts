import { existsSync, readFileSync } from "node:fs";
import { Keypair } from "@stellar/stellar-sdk";
import { TESTNET_PASSPHRASE, TESTNET_RPC, TollstreamError, type ChainConfig } from "./chain.js";

export interface Env {
  chain: ChainConfig;
  issuer: Keypair;
  provider: Keypair;
  agent: Keypair;
  commitment: Keypair;
  tokenId: string;
  factoryId: string;
}

/** Minimal .env parser so the CLI and gateway share one source of config. */
export function loadDotEnv(path = ".env"): Record<string, string> {
  if (!existsSync(path)) return {};
  const out: Record<string, string> = {};
  for (const line of readFileSync(path, "utf8").split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m?.[1] && m[2] !== undefined) out[m[1]] = m[2];
  }
  return out;
}

export function need(vars: Record<string, string | undefined>, key: string): string {
  const v = vars[key];
  if (!v) throw new TollstreamError(`${key} is not set. Run \`pnpm bootstrap\` first (it writes .env).`);
  return v;
}

export function loadEnv(): Env {
  const vars = { ...loadDotEnv(), ...process.env };
  return {
    chain: {
      rpcUrl: vars.STELLAR_RPC_URL ?? TESTNET_RPC,
      passphrase: vars.STELLAR_NETWORK_PASSPHRASE ?? TESTNET_PASSPHRASE,
    },
    issuer: Keypair.fromSecret(need(vars, "ISSUER_SECRET")),
    provider: Keypair.fromSecret(need(vars, "PROVIDER_SECRET")),
    agent: Keypair.fromSecret(need(vars, "AGENT_SECRET")),
    commitment: Keypair.fromSecret(need(vars, "COMMITMENT_SECRET")),
    tokenId: need(vars, "TOKEN_CONTRACT_ID"),
    factoryId: need(vars, "FACTORY_CONTRACT_ID"),
  };
}

export interface AccountEnv extends Env {
  accountId: string;
  adminSignerSecret: string;
  agentSigner: Keypair;
  providerPolicyId: string;
  spendingLimitPolicyId: string;
  rules: { open: number; token: number; default: number };
}

/** Env plus the smart account created by `pnpm setup:account`. */
export function loadAccountEnv(): AccountEnv {
  const vars = { ...loadDotEnv(), ...process.env };
  const num = (k: string): number => Number(need(vars, k));
  return {
    ...loadEnv(),
    accountId: need(vars, "ACCOUNT_ID"),
    adminSignerSecret: need(vars, "ADMIN_SIGNER_SECRET"),
    agentSigner: Keypair.fromSecret(need(vars, "AGENT_SIGNER_SECRET")),
    providerPolicyId: need(vars, "PROVIDER_POLICY_ID"),
    spendingLimitPolicyId: need(vars, "SPENDING_LIMIT_POLICY_ID"),
    rules: { open: num("RULE_OPEN"), token: num("RULE_TOKEN"), default: num("RULE_DEFAULT") },
  };
}
