import { Address, Keypair, hash, nativeToScVal, xdr } from "@stellar/stellar-sdk";

/** Domain separator used by the one-way channel contract. */
export const COMMITMENT_DOMAIN = "chancmmt";

export function networkId(passphrase: string): Buffer {
  return Buffer.from(hash(Buffer.from(passphrase, "utf8")));
}

function entry(key: string, val: xdr.ScVal): xdr.ScMapEntry {
  return new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(key), val });
}

/**
 * Builds the exact bytes the channel contract's `prepare_commitment` returns:
 * an XDR ScMap with keys sorted alphabetically (amount, channel, domain, network).
 * `amount` is the cumulative total owed to the provider, in token base units.
 */
export function prepareCommitment(channelId: string, amount: bigint, passphrase: string): Buffer {
  if (amount < 0n) throw new RangeError("commitment amount must not be negative");
  const map = xdr.ScVal.scvMap([
    entry("amount", nativeToScVal(amount, { type: "i128" })),
    entry("channel", new Address(channelId).toScVal()),
    entry("domain", xdr.ScVal.scvSymbol(COMMITMENT_DOMAIN)),
    entry("network", xdr.ScVal.scvBytes(networkId(passphrase))),
  ]);
  return Buffer.from(map.toXDR());
}

export function signCommitment(
  commitmentKey: Keypair,
  channelId: string,
  amount: bigint,
  passphrase: string,
): Buffer {
  return Buffer.from(commitmentKey.sign(prepareCommitment(channelId, amount, passphrase)));
}

export function verifyCommitment(
  commitmentPublicKey: string,
  channelId: string,
  amount: bigint,
  signature: Buffer,
  passphrase: string,
): boolean {
  if (signature.length !== 64) return false;
  return Keypair.fromPublicKey(commitmentPublicKey).verify(
    prepareCommitment(channelId, amount, passphrase),
    signature,
  );
}
