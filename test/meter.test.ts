import { describe, expect, it } from "vitest";
import { Meter, Rejection, checkChannel } from "../gateway/src/meter.js";
import { CommitmentStore } from "../gateway/src/store.js";
import { signCommitment } from "../sdk/src/commitment.js";
import { CHANNEL, OTHER_CHANNEL, channelInfo, commitmentKey, meterCfg } from "./helpers.js";

const sign = (amount: bigint, channel = CHANNEL) =>
  signCommitment(commitmentKey, channel, amount, meterCfg.passphrase).toString("hex");

function setup(deposit = 5_000_000n) {
  const store = new CommitmentStore(":memory:");
  const meter = new Meter(CHANNEL, channelInfo({ deposited: deposit }), store, meterCfg);
  return { store, meter };
}

const code = (fn: () => void): string => {
  try { fn(); } catch (e) { if (e instanceof Rejection) return e.code; throw e; }
  return "accepted";
};

describe("channel checks", () => {
  it("rejects unknown channels and other providers", () => {
    expect(code(() => checkChannel(undefined, meterCfg))).toBe("channel_not_found");
    expect(code(() => checkChannel(channelInfo({ to: "GAAAA" }), meterCfg))).toBe("wrong_provider");
    expect(code(() => checkChannel(channelInfo(), meterCfg))).toBe("accepted");
  });
});

describe("commitment validation", () => {
  it("accepts a valid higher commitment and persists it", () => {
    const { store, meter } = setup();
    meter.accept(CHANNEL, 1600n, sign(1600n));
    expect(store.get(CHANNEL)?.amount).toBe(1600n);
  });
  it("rejects replay and lower amounts", () => {
    const { meter } = setup();
    meter.accept(CHANNEL, 3200n, sign(3200n));
    expect(code(() => meter.accept(CHANNEL, 3200n, sign(3200n)))).toBe("not_increasing");
    expect(code(() => meter.accept(CHANNEL, 1600n, sign(1600n)))).toBe("not_increasing");
  });
  it("rejects wrong channel, above-deposit and bad signatures", () => {
    const { meter } = setup(10_000n);
    expect(code(() => meter.accept(OTHER_CHANNEL, 100n, sign(100n, OTHER_CHANNEL)))).toBe("wrong_channel");
    expect(code(() => meter.accept(CHANNEL, 10_001n, sign(10_001n)))).toBe("above_deposit");
    expect(code(() => meter.accept(CHANNEL, 200n, sign(300n)))).toBe("bad_signature");
    expect(code(() => meter.accept(CHANNEL, 200n, "00".repeat(64)))).toBe("bad_signature");
  });
  it("rejects commitments on a closed channel", () => {
    const { store, meter } = setup();
    meter.accept(CHANNEL, 100n, sign(100n));
    store.markClosed(CHANNEL);
    expect(code(() => meter.accept(CHANNEL, 200n, sign(200n)))).toBe("channel_closed");
  });
  it("survives a gateway restart (state is in SQLite, not memory)", () => {
    const { store } = setup();
    new Meter(CHANNEL, channelInfo(), store, meterCfg).accept(CHANNEL, 700n, sign(700n));
    const again = new Meter(CHANNEL, channelInfo(), store, meterCfg);
    expect(code(() => again.accept(CHANNEL, 700n, sign(700n)))).toBe("not_increasing");
  });
});

describe("credit window", () => {
  it("pauses after 48 unpaid tokens and resumes after a commitment", () => {
    const { meter } = setup();
    for (let i = 0; i < 48; i++) { expect(meter.canServe()).toBe(true); meter.recordServed(); }
    expect(meter.canServe()).toBe(false);
    meter.accept(CHANNEL, 1600n, sign(1600n)); // 16 tokens paid
    expect(meter.canServe()).toBe(true);
    expect(meter.unpaidTokens).toBe(32);
  });
  it("owed grows with served tokens at the posted price", () => {
    const { meter } = setup();
    for (let i = 0; i < 10; i++) meter.recordServed();
    expect(meter.owed).toBe(1000n);
  });
  it("stops serving when the deposit would be exceeded", () => {
    const { meter } = setup(300n);
    for (let i = 0; i < 3; i++) meter.recordServed();
    expect(meter.canServe()).toBe(false);
  });
});
