import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { channelBalance, initialState, refund, sessionLength, stateAt, unpaidTokens, windowLeft, type Session } from "../web/src/replay.js";

const session = JSON.parse(readFileSync("web/public/data/session.json", "utf8")) as Session;

describe("replay engine on the recorded testnet session", () => {
  it("starts empty", () => {
    const st = stateAt(session, -1);
    expect(st).toEqual(initialState(session));
    expect(st.served).toBe(0);
  });

  it("is deterministic: same time, same state", () => {
    expect(stateAt(session, 9000)).toEqual(stateAt(session, 9000));
  });

  it("never lets unpaid tokens exceed the credit window at any recorded moment", () => {
    for (let t = 0; t <= sessionLength(session); t += 50) {
      const st = stateAt(session, t);
      expect(unpaidTokens(st)).toBeLessThanOrEqual(session.creditWindow);
      expect(windowLeft(st)).toBeGreaterThanOrEqual(0);
    }
  });

  it("pauses exactly when the window is used up, then resumes after a payment", () => {
    const pausedEv = session.events.find((e) => e.type === "paused");
    const resumedEv = session.events.find((e) => e.type === "resumed");
    if (!pausedEv || !resumedEv) throw new Error("recording has no pause");
    const during = stateAt(session, pausedEv.t + 1);
    expect(during.paused).toBe(true);
    expect(windowLeft(during)).toBe(0);
    expect(stateAt(session, resumedEv.t + 1).paused).toBe(false);
  });

  it("ends with 300 tokens paid, settled, and the rest refunded", () => {
    const end = stateAt(session, sessionLength(session));
    expect(end.served).toBe(300);
    expect(end.closed?.amount).toBe(60_000);
    expect(end.closed?.txHash).toBe(session.closeTx);
    expect(channelBalance(end)).toBe(0);
    expect(refund(end)).toBe(Number(session.depositBaseUnits) - 60_000);
  });
});

describe("every replay source offered by the web app", () => {
  const sources = JSON.parse(readFileSync("web/public/data/sources.json", "utf8")) as { id: string; file: string }[];
  it("lists the mock source first and every file replays to a settled end within the credit window", () => {
    expect(sources[0]?.id).toBe("mock");
    for (const src of sources) {
      const sess = JSON.parse(readFileSync(`web/public/data/${src.file}`, "utf8")) as Session;
      for (let t = 0; t <= sessionLength(sess); t += 100) expect(unpaidTokens(stateAt(sess, t))).toBeLessThanOrEqual(sess.creditWindow);
      expect(stateAt(sess, sessionLength(sess)).closed?.txHash).toBe(sess.closeTx);
    }
  });
});
