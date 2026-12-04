import { describe, expect, it } from "vitest";
import type {
  WebSocketCancelUpdate,
  WebSocketOrderUpdate,
  WebSocketTradeUpdate,
} from "@gammaswap/v2-exchange-sdk";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import {
  acceptBalanceSnapshot,
  orderReservations,
  projectedBalance,
} from "../src/runtime/accountBalance.js";
import { retainUnresolvedEpoch } from "../src/runtime/state.js";
import {
  applyOwnOrderUpdate,
  finishOwnOrderSubmission,
  prepareOwnOrder,
  processOwnMarketUpdate,
  reconcileOwnOrderSnapshot,
  registerOwnOrder,
} from "../src/runtime/ownOrders.js";
import type { ApiPendingResponse, PendingOrder } from "../src/utils/types.js";

function context() {
  const bot = createBotContext({ ASSET_ID: "1" });
  bot.state.epoch = 3n;
  bot.state.account = "account";
  return bot;
}

function order(overrides: Partial<PendingOrder> = {}): PendingOrder {
  return {
    id: "order-1",
    epoch: 3n,
    side: "buy",
    price: 400_000,
    size: 2_000_000,
    time: 1,
    account: "account",
    ...overrides,
  };
}

function snapshot(
  seqId = 10n,
  buys: PendingOrder[] = [],
  sells: PendingOrder[] = [],
): ApiPendingResponse {
  return { assetId: 1n, epoch: 3n, seqId, ts: 1n, buys, sells };
}

function opened(seqId = 11n, input = order()): WebSocketOrderUpdate {
  return {
    type: "order",
    assetId: 1n,
    epoch: input.epoch,
    seqId,
    data: {
      assetId: 1n,
      epoch: input.epoch,
      orderId: input.id,
      side: input.side,
      price: BigInt(input.price),
      size: BigInt(input.size),
      arrivalTime: BigInt(input.time),
      tif: "GTC",
      type: "FILL",
    },
  };
}

function trade(seqId = 12n, fill = 700_000n, orderId = "order-1"): WebSocketTradeUpdate {
  return {
    ...opened(seqId),
    type: "trade",
    data: { ...opened(seqId).data, orderId, id: 100n, fillPrice: 400_000n, fill },
  };
}

function cancelled(seqId = 12n, cancelId = "order-1"): WebSocketCancelUpdate {
  return {
    type: "cancel",
    assetId: 1n,
    epoch: 3n,
    seqId,
    data: { assetId: 1n, epoch: 3n, orderId: "cancel-command", cancelId, arrivalTime: 2n },
  };
}

describe("own order tracking", () => {
  it("requires a balance snapshot covering the newest settled fill independently of inventory", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      const tracking = bot.state.balanceTracking;
      const balance = { account: bot.state.account, ts: 1, pending: 0n, balance: 500n };
      acceptBalanceSnapshot(tracking, { ...balance, txId: 98n });
      registerOwnOrder(order());
      bot.state.inventorySeq = { epoch: 3n, seqId: 20n };

      const first = trade(11n);
      first.data.id = 99n;
      const second = trade(12n);
      processOwnMarketUpdate(first);
      processOwnMarketUpdate(second);
      processOwnMarketUpdate(first);
      expect(bot.state.invBase).toBe(0);
      expect(projectedBalance(tracking)).toBeNull();

      acceptBalanceSnapshot(tracking, { ...balance, txId: 99n });
      expect(projectedBalance(tracking)).toBeNull();
      acceptBalanceSnapshot(tracking, { ...balance, txId: 100n, balance: 300n });
      processOwnMarketUpdate(second);
      acceptBalanceSnapshot(tracking, { ...balance, txId: 98n });
      expect(projectedBalance(tracking)).toBe(300n);

      const selfTrade = trade(13n, 100_000n);
      selfTrade.data.id = 0n;
      processOwnMarketUpdate(selfTrade);
      expect(projectedBalance(tracking)).toBe(300n);
      acceptBalanceSnapshot(tracking, balance);
      expect(projectedBalance(tracking)).toBeNull();
    });
  });

  it("transfers a submission hold to resting margin and releases it on a self-trade", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      const reservations = () => orderReservations(bot.state, bot.orderIntents.getOutstanding());
      const buy = order({ size: 10_000_000 });
      const intent = bot.orderIntents.getOrCreate({
        kind: "place",
        assetId: "1",
        epoch: buy.epoch,
        slot: "bid",
        side: buy.side,
        price: buy.price,
        size: buy.size,
      });
      prepareOwnOrder(intent, buy.id);
      finishOwnOrderSubmission(buy.id);
      prepareOwnOrder(intent, buy.id);
      expect(reservations()).toEqual({ confirmed: 0n, submitted: 4_000_000n });
      processOwnMarketUpdate(opened(11n, buy));
      expect(reservations()).toEqual({ confirmed: 4_000_000n, submitted: 0n });

      bot.state.accountBalance = 20_000_000;
      bot.state.invBase = 5_000_000;
      bot.state.inventorySeq = { epoch: buy.epoch, seqId: 11n };
      const stp = trade(12n, 3_000_000n);
      stp.data.id = 0n;
      expect(processOwnMarketUpdate(stp)).toBe("changed");
      expect(reservations()).toEqual({ confirmed: 2_800_000n, submitted: 0n });
      expect(bot.state.invBase).toBe(5_000_000);
      expect(bot.state.accountBalance).toBe(20_000_000);
      processOwnMarketUpdate(cancelled(13n));
      expect(reservations()).toEqual({ confirmed: 0n, submitted: 0n });
    });
  });

  it("includes resting and submitted sell margin in a settling epoch", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      const sell = order({ side: "sell", size: 2_000_001 });
      reconcileOwnOrderSnapshot(snapshot(10n, [], [sell]));
      const intent = bot.orderIntents.getOrCreate({
        kind: "cancel-replace",
        assetId: "1",
        epoch: sell.epoch,
        slot: "ask",
        side: sell.side,
        price: 300_000,
        size: sell.size,
        targetOrderHash: sell.id,
      });
      prepareOwnOrder(intent, "replacement");
      retainUnresolvedEpoch(bot.state, 10n);
      bot.state.epoch = 4n;
      expect(orderReservations(bot.state, bot.orderIntents.getOutstanding())).toEqual({
        confirmed: 1_200_001n,
        submitted: 200_000n,
      });
    });
  });

  it("registers ownership without treating a prepared order as accepted", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      const tracked = registerOwnOrder(order());

      expect(tracked).toMatchObject({ status: "submitted", submissionPending: true });
      expect(bot.state.ownOrders.orders.get("order-1")).toBe(tracked);
      expect(bot.state.pending.size).toBe(0);
      expect([...bot.state.pendingBuys.values()]).toEqual([]);
    });
  });

  it("confirms orders and keeps the map and sorted trees consistent through fills", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot());
      registerOwnOrder(order());
      registerOwnOrder(order({ id: "ask", side: "sell", price: 600_000 }));
      applyOwnOrderUpdate(opened());
      applyOwnOrderUpdate(opened(12n, order({ id: "ask", side: "sell", price: 600_000 })));
      const partial = applyOwnOrderUpdate(trade(13n));

      expect(partial).toMatchObject({ changed: true, order: { status: "open" } });
      expect(bot.state.pending.get("order-1")?.size).toBe(1_300_000);
      expect([...bot.state.pendingBuys.values()]).toEqual([bot.state.pending.get("order-1")]);
      expect([...bot.state.pendingSells.values()]).toEqual([bot.state.pending.get("ask")]);

      const full = applyOwnOrderUpdate(trade(14n, 1_300_000n));

      expect(full?.order.status).toBe("filled");
      expect(bot.state.pending.has("order-1")).toBe(false);
      expect([...bot.state.pendingBuys.values()]).toEqual([]);
      expect(bot.state.pending.size).toBe(1);
      expect(bot.state.ownOrders.orders.has("order-1")).toBe(true);
      expect(bot.state.invBase).toBe(0);
      expect(bot.state.inventorySeq).toBeNull();
    });
  });

  it("recognizes a fill for a prepared hash before any HTTP or order confirmation", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      const result = applyOwnOrderUpdate(trade());

      expect(result?.order).toMatchObject({ status: "open", submissionPending: true });
      expect(bot.state.pending.get("order-1")?.size).toBe(1_300_000);
    });
  });

  it("does not reset remaining quantity or terminal state when the same hash is retried", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      const tracked = registerOwnOrder(order());
      applyOwnOrderUpdate(trade());
      finishOwnOrderSubmission("order-1");
      expect(registerOwnOrder(order())).toBe(tracked);
      expect(tracked?.order.size).toBe(1_300_000);

      applyOwnOrderUpdate(trade(13n, 1_300_000n));
      expect(registerOwnOrder(order())?.status).toBe("filled");
      expect(bot.state.pending.size).toBe(0);
    });
  });

  it("ignores duplicate and older updates without restoring an original order size", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      applyOwnOrderUpdate(opened());
      applyOwnOrderUpdate(trade());

      expect(applyOwnOrderUpdate(trade())?.changed).toBe(false);
      expect(applyOwnOrderUpdate(opened())?.changed).toBe(false);
      expect(bot.state.pending.get("order-1")?.size).toBe(1_300_000);
      expect([...bot.state.pendingBuys.values()]).toHaveLength(1);
    });
  });

  it("cancels the target hash rather than the cancel command hash", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
      const result = applyOwnOrderUpdate(cancelled());

      expect(result?.order.status).toBe("cancelled");
      expect(bot.state.pending.size).toBe(0);
      expect([...bot.state.pendingBuys.values()]).toEqual([]);
    });
  });

  it("tracks cancellation and replacement confirmation as separate order lifecycles", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
      const replacement = order({ id: "replacement", price: 410_000 });
      registerOwnOrder(replacement);
      expect(bot.state.pending.has("order-1")).toBe(true);
      expect(bot.state.pending.has("replacement")).toBe(false);

      applyOwnOrderUpdate(cancelled(11n));
      applyOwnOrderUpdate(opened(12n, replacement));

      expect([...bot.state.pending.keys()]).toEqual(["replacement"]);
      expect(bot.state.ownOrders.orders.get("order-1")?.status).toBe("cancelled");
      expect([...bot.state.pendingBuys.values()]).toEqual([replacement]);
    });
  });

  it.each([true, false])(
    "settles a replacement after both legs are observed (cancel first=%s)",
    (cancelFirst) => {
      const bot = context();
      runWithBotContext(bot, () => {
        reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
        const replacement = order({ id: "replacement", price: 410_000 });
        const intent = bot.orderIntents.getOrCreate({
          kind: "cancel-replace",
          assetId: "1",
          epoch: 3n,
          slot: "buy:410000",
          side: "buy",
          price: replacement.price,
          size: replacement.size,
          targetOrderHash: order().id,
        });
        prepareOwnOrder(intent, replacement.id);
        processOwnMarketUpdate(cancelFirst ? cancelled(11n) : opened(11n, replacement));
        expect(bot.orderIntents.getOutstanding()).toContain(intent);
        reconcileOwnOrderSnapshot(snapshot(11n, cancelFirst ? [] : [order(), replacement]));
        expect(bot.orderIntents.getOutstanding()).toContain(intent);
        processOwnMarketUpdate(cancelFirst ? opened(12n, replacement) : cancelled(12n));
        expect(intent.outcome).toBe("cancel-replace-succeeded");
        expect(bot.orderIntents.getOutstanding()).toEqual([]);
      });
    },
  );

  it("does not remove the old order when an unconfirmed replacement is rejected", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
      registerOwnOrder(order({ id: "replacement" }));
      finishOwnOrderSubmission("replacement", true);

      expect(bot.state.ownOrders.orders.has("replacement")).toBe(false);
      expect(bot.state.pending.has("order-1")).toBe(true);
    });
  });

  it("does not let a late HTTP rejection overwrite a WebSocket confirmation", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      applyOwnOrderUpdate(opened());
      finishOwnOrderSubmission("order-1", true);

      expect(bot.state.ownOrders.orders.get("order-1")?.status).toBe("open");
      expect(bot.state.pending.has("order-1")).toBe(true);
    });
  });

  it("reconciles both sides and rejects snapshots older than a newer own order update", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      const ask = order({ id: "ask", side: "sell", price: 600_000 });
      reconcileOwnOrderSnapshot(snapshot(10n, [order()], [ask]));
      applyOwnOrderUpdate(trade(11n));

      expect(reconcileOwnOrderSnapshot(snapshot(10n, [order()]))).toBe(false);
      expect(bot.state.pending.get("order-1")?.size).toBe(1_300_000);
      expect(bot.state.pending.has("ask")).toBe(true);

      expect(reconcileOwnOrderSnapshot(snapshot(12n, [order({ size: 1_000_000 })]))).toBe(true);
      expect(bot.state.pending.get("order-1")?.size).toBe(1_000_000);
      expect(bot.state.ownOrders.orders.get("ask")?.status).toBe("closed");
      expect([...bot.state.pendingSells.values()]).toEqual([]);
    });
  });

  it("keeps an unknown submission when an empty snapshot cannot prove its outcome", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      finishOwnOrderSubmission("order-1");
      reconcileOwnOrderSnapshot(snapshot(20n));

      expect(bot.state.ownOrders.orders.get("order-1")?.status).toBe("submitted");
      expect(bot.state.pending.size).toBe(0);
    });
  });

  it("retains ownership for queued fills already covered by the order snapshot", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
      bot.state.inventorySeq = { epoch: 3n, seqId: 10n };
      reconcileOwnOrderSnapshot(snapshot(12n));

      const result = applyOwnOrderUpdate(trade(11n, 2_000_000n));

      expect(result).toMatchObject({ changed: false, order: { status: "closed" } });
      expect(result?.order.order.side).toBe("buy");
      expect(bot.state.pending.size).toBe(0);
      expect(bot.state.inventorySeq.seqId).toBe(10n);
    });
  });

  it("updates order quantity even when the position snapshot already covers the fill", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
      bot.state.inventorySeq = { epoch: 3n, seqId: 20n };
      bot.state.invBase = 700_000;

      expect(applyOwnOrderUpdate(trade(11n))?.changed).toBe(true);
      expect(bot.state.pending.get("order-1")?.size).toBe(1_300_000);
      expect(bot.state.ownOrders.seqId).toBe(11n);
      expect(bot.state.inventorySeq.seqId).toBe(20n);
      expect(bot.state.invBase).toBe(700_000);
    });
  });

  it("recognizes a submitted order's covered confirmation without reopening it", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      reconcileOwnOrderSnapshot(snapshot(12n));
      expect(applyOwnOrderUpdate(opened(11n))?.order.status).toBe("closed");
      expect(applyOwnOrderUpdate(trade(12n, 2_000_000n))).not.toBeNull();
      expect(bot.state.pending.size).toBe(0);
    });
  });

  it("only prunes terminal metadata once both snapshots cover it and HTTP has finished", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      applyOwnOrderUpdate(trade(11n, 2_000_000n));
      bot.state.inventorySeq = { epoch: 3n, seqId: 10n };
      reconcileOwnOrderSnapshot(snapshot(11n));
      expect(bot.state.ownOrders.orders.has("order-1")).toBe(true);

      bot.state.inventorySeq = { epoch: 3n, seqId: 11n };
      reconcileOwnOrderSnapshot(snapshot(11n));
      expect(bot.state.ownOrders.orders.has("order-1")).toBe(true);

      finishOwnOrderSubmission("order-1");
      reconcileOwnOrderSnapshot(snapshot(11n));
      expect(bot.state.ownOrders.orders.size).toBe(0);
    });
  });

  it("does not accumulate a lifetime history of completed orders", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      for (let i = 0; i < 100; i++) {
        const seqId = BigInt(i * 2 + 1);
        const id = `order-${i}`;
        registerOwnOrder(order({ id }));
        applyOwnOrderUpdate(trade(seqId, 2_000_000n, id));
        finishOwnOrderSubmission(id);
        bot.state.inventorySeq = { epoch: 3n, seqId };
        reconcileOwnOrderSnapshot(snapshot(seqId));
        expect(bot.state.ownOrders.orders.size).toBe(0);
      }
    });
  });

  it.each([undefined, 0n, 100n])("handles journal id %s without changing inventory", (id) => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      const update = trade();
      update.data.id = id;
      const result = applyOwnOrderUpdate(update);

      expect(result?.needsReconciliation).toBe(id == null);
      expect(bot.state.pending.get("order-1")?.size).toBe(1_300_000);
      expect(bot.state.invBase).toBe(0);
    });
  });

  it("requests reconciliation for an invalid fill without mutating quantities", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(10n, [order()]));
      expect(applyOwnOrderUpdate(trade(11n, 3_000_000n))).toMatchObject({
        changed: false,
        needsReconciliation: true,
      });
      expect(bot.state.pending.get("order-1")?.size).toBe(2_000_000);
      expect(bot.state.ownOrders.seqId).toBe(10n);
    });
  });

  it("ignores unrelated orders, assets and epochs", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      registerOwnOrder(order());
      expect(applyOwnOrderUpdate(trade(11n, 1n, "other"))).toBeNull();
      expect(applyOwnOrderUpdate({ ...opened(), assetId: 2n })).toBeNull();
      expect(applyOwnOrderUpdate({ ...opened(), epoch: 2n })).toBeNull();
      expect(reconcileOwnOrderSnapshot({ ...snapshot(), assetId: 2n })).toBe(false);
      expect(reconcileOwnOrderSnapshot({ ...snapshot(), epoch: 2n })).toBe(false);
      expect(registerOwnOrder(order({ epoch: 2n }))).toBeNull();
      expect(bot.state.ownOrders.orders.size).toBe(1);
    });
  });

  it("starts the next epoch with fresh tracking and pending trees", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      reconcileOwnOrderSnapshot(snapshot(100n, [order()]));
      bot.state.epoch = 4n;
      registerOwnOrder(order({ id: "next", epoch: 4n }));

      expect(bot.state.ownOrders.epoch).toBe(4n);
      expect(bot.state.ownOrders.seqId).toBeNull();
      expect([...bot.state.ownOrders.orders.keys()]).toEqual(["next"]);
      expect(bot.state.pending.size).toBe(0);
      expect([...bot.state.pendingBuys.values()]).toEqual([]);
      expect(applyOwnOrderUpdate(opened(101n))).toBeNull();
    });
  });

  it("keeps ownership state isolated between bots", () => {
    const first = context();
    const second = context();
    runWithBotContext(first, () => {
      registerOwnOrder(order());
      applyOwnOrderUpdate(opened());
    });

    expect(first.state.ownOrders.orders.size).toBe(1);
    expect(second.state.ownOrders.orders.size).toBe(0);
    expect(second.state.pending.size).toBe(0);
  });
});
