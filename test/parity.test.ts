import { existsSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Keypair } from "@stellar/stellar-sdk";
import { defaultChain, i128, view } from "../sdk/src/chain.js";
import { prepareCommitment } from "../sdk/src/commitment.js";

interface Deployment { demo?: { coreLoop?: { channelId: string } } | null; accounts: { provider: string } }
const file = "deployments/testnet.json";
const dep = existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as Deployment) : undefined;
const channelId = dep?.demo?.coreLoop?.channelId;

// Integration test against the deployed demo channel (read-only simulation, no secrets needed).
describe.skipIf(!channelId || process.env.SKIP_NETWORK_TESTS === "1")("commitment byte parity with the contract", () => {
  it.each([0n, 1n, 1600n, 30_000n, 5_000_000n])("matches prepare_commitment for amount %s", async (amount) => {
    const onChain = (await view(defaultChain, dep!.accounts.provider, channelId!, "prepare_commitment", [i128(amount)])) as Uint8Array;
    const local = prepareCommitment(channelId!, amount, defaultChain.passphrase);
    expect(Buffer.from(onChain).toString("hex")).toBe(local.toString("hex"));
  }, 30_000);
  void Keypair;
});
