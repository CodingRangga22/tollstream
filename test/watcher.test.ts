import { describe, expect, it } from "vitest";
import { CommitmentStore } from "../gateway/src/store.js";
import { settleClosing } from "../gateway/src/watcher.js";
import { CHANNEL, FakeChain } from "./helpers.js";

describe("settle on close_start", () => {
  it("submits the stored highest commitment when a Close event appears, once", async () => {
    const store = new CommitmentStore(":memory:");
    store.putIfHigher(CHANNEL, 4200n, "ab".repeat(64));
    const chain = new FakeChain();

    let r = await settleClosing(chain, store, undefined);
    expect(r.settled).toHaveLength(0);

    chain.closing.add(CHANNEL);
    r = await settleClosing(chain, store, r.cursor);
    expect(r.settled).toEqual([{ channel: CHANNEL, txHash: "tx1", amount: 4200n }]);
    expect(chain.closes[0]?.amount).toBe(4200n);
    expect(store.get(CHANNEL)?.closed).toBe(true);

    r = await settleClosing(chain, store, r.cursor);
    expect(chain.closes).toHaveLength(1);
  });
});
