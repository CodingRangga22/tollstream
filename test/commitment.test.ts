import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { prepareCommitment, signCommitment, verifyCommitment } from "../sdk/src/commitment.js";
import { TESTNET_PASSPHRASE } from "../sdk/src/chain.js";

const channel = "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA";

describe("commitment", () => {
  it("is deterministic and amount-sensitive", () => {
    const a = prepareCommitment(channel, 100n, TESTNET_PASSPHRASE);
    expect(a.equals(prepareCommitment(channel, 100n, TESTNET_PASSPHRASE))).toBe(true);
    expect(a.equals(prepareCommitment(channel, 101n, TESTNET_PASSPHRASE))).toBe(false);
  });
  it("signs and verifies, rejects tampering", () => {
    const k = Keypair.random();
    const sig = signCommitment(k, channel, 50n, TESTNET_PASSPHRASE);
    expect(verifyCommitment(k.publicKey(), channel, 50n, sig, TESTNET_PASSPHRASE)).toBe(true);
    expect(verifyCommitment(k.publicKey(), channel, 51n, sig, TESTNET_PASSPHRASE)).toBe(false);
    expect(verifyCommitment(Keypair.random().publicKey(), channel, 50n, sig, TESTNET_PASSPHRASE)).toBe(false);
  });
  it("rejects negative amounts", () => {
    expect(() => prepareCommitment(channel, -1n, TESTNET_PASSPHRASE)).toThrow(RangeError);
  });
});
