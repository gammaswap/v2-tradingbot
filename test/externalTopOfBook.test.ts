import { expect, it, vi } from "vitest";
import type { TopOfBookFeed } from "../src/index.js";
import { RuntimeEventQueue } from "../src/runtime/events.js";
import { ExternalTopOfBookSubscription } from "../src/runtime/externalTopOfBook.js";
import { createInitialState } from "../src/runtime/state.js";

it("keeps a per-market snapshot, expires it, and rejects updates from stopped subscriptions", () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(10_000);
  try {
    const state = createInitialState();
    state.epoch = 1n;
    state.asset = {
      assetId: 123n,
      epoch: 1n,
      expiration: 100n,
      registered: true,
      isResolved: false,
      assetType: 0n,
      strikePrice: 0n,
      resolutionPrice: 0n,
      ledger: "",
    };
    const queue = new RuntimeEventQueue();
    const start = vi.fn<TopOfBookFeed["start"]>();
    const subscription = new ExternalTopOfBookSubscription(
      { feed: { start }, bufferTicks: 1, staleAfterMs: 100 },
      state,
      queue,
    );
    const prices = { bestBid: 490_000, bestAsk: 510_000 };

    subscription.syncMarket();
    subscription.syncMarket();
    expect(start).toHaveBeenCalledOnce();
    const [first, publish, firstSignal] = start.mock.calls[0];
    expect(first).toEqual({ assetId: "123", epoch: 1n, expiration: 100n });
    publish({ ...prices, verifiedAtMs: Date.now() });
    expect(queue.drain()).toEqual([{ type: "external-top-of-book-changed" }]);

    clock.mockReturnValue(10_050);
    publish({ ...prices, verifiedAtMs: Date.now() });
    expect(subscription.nextExpiryAt()).toBe(10_150);
    expect(queue.drain()).toEqual([]);
    clock.mockReturnValue(10_150);
    subscription.expire();
    expect(state.externalTopOfBook).toBeNull();
    expect(queue.drain()).toEqual([{ type: "external-top-of-book-changed" }]);

    state.epoch = 2n;
    state.asset = { ...state.asset, epoch: 2n, expiration: 200n };
    subscription.syncMarket();
    expect(firstSignal.aborted).toBe(true);
    const [second, publishNew, secondSignal] = start.mock.calls[1];
    expect(second.epoch).toBe(2n);
    publish({ ...prices, verifiedAtMs: Date.now() });
    expect(state.externalTopOfBook).toBeNull();
    publishNew({ bestBid: 520_000, bestAsk: 510_000, verifiedAtMs: Date.now() });
    expect(state.externalTopOfBook).toBeNull();
    publishNew({ bestBid: null, bestAsk: 510_000, verifiedAtMs: Date.now() });
    expect(state.externalTopOfBook?.bestAsk).toBe(510_000);

    subscription.close();
    expect(secondSignal.aborted).toBe(true);
    expect(state.externalTopOfBook).toBeNull();
  } finally {
    clock.mockRestore();
  }
});
