import { acceptBalanceSnapshot } from "../src/runtime/accountBalance.js";
import { registerOwnOrder, reconcileOwnOrderSnapshot } from "../src/runtime/ownOrders.js";
import type {
  WebSocketOrderUpdate,
  WebSocketTradeUpdate,
  WebSocketCancelUpdate,
} from "@gammaswap/v2-exchange-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RuntimeEventQueue } from "../src/runtime/events.js";
import {
  buildBookSnapshot,
  createLocalOrderBookState,
  installBookSnapshot,
} from "../src/runtime/orderbookReducer.js";
import { createInitialState, startFlatten } from "../src/runtime/state.js";
import type { Asset } from "../src/utils/types.js";

const apiGetBook = vi.fn();
vi.mock("../src/api/api.js", () => ({ apiGetBook }));

const refreshAccountBalance = vi.fn();
const refreshPrivateState = vi.fn().mockResolvedValue(undefined);
const runAggression = vi.fn().mockResolvedValue(undefined);
const reconcileOrderIntents = vi.fn().mockResolvedValue(true);
const reconcileSettlingEpochs = vi.fn();
const recoverUnknownOrderIntents = vi.fn();
const runAssetEpochCheck = vi.fn();
const runQuoteMaintenance = vi.fn().mockResolvedValue(undefined);
const cancelQuotesWhileStale = vi.fn().mockResolvedValue(undefined);
const cancelQuotesForExpiredEpoch = vi.fn().mockResolvedValue(undefined);
vi.mock("../src/runtime/loops.js", () => ({
  cancelQuotesForExpiredEpoch,
  cancelQuotesWhileStale,
  refreshAccountBalance,
  refreshPrivateState,
  runAggression,
  reconcileOrderIntents,
  runAssetEpochCheck,
  reconcileSettlingEpochs,
  recoverUnknownOrderIntents,
  runQuoteMaintenance,
}));

const { runCoordinatorStep } = await import("../src/runtime/coordinator.js");
const { resyncBook, runMarketDataLoop, recoverPrivateStream } =
  await import("../src/runtime/marketData.js");
const { STATE } = await import("../src/runtime/state.js");
const { RUNTIME_CFG } = await import("../src/runtime/context.js");
const { ORDER_INTENTS } = await import("../src/runtime/orderIntent.js");

function asset(isResolved = false): Asset {
  return {
    assetId: 1n,
    epoch: 1n,
    registered: true,
    expiration: 1_700_000_900n,
    assetType: 2n,
    strikePrice: 500_000n,
    resolutionPrice: isResolved ? 600_000n : 0n,
    isResolved,
    ledger: "0xledger",
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  // @ts-ignore
  RUNTIME_CFG.ASSET_ID = "1";
  STATE.balanceTracking = createInitialState().balanceTracking;
  STATE.ownOrders = createInitialState().ownOrders;
  STATE.asset = asset();
  STATE.epoch = 1n;
  // @ts-ignore
  RUNTIME_CFG.IS_TAKER = false;
  apiGetBook.mockReset();
  refreshAccountBalance.mockImplementation(async () => {
    acceptBalanceSnapshot(STATE.balanceTracking, {
      account: STATE.account,
      ts: Date.now(),
      txId: STATE.balanceTracking.requiredTxId,
      balance: 10_000_000n,
      pending: 0n,
    });
    return true;
  });
  refreshPrivateState.mockClear();
  recoverUnknownOrderIntents.mockReset().mockResolvedValue(false);
  for (const intent of ORDER_INTENTS.getOutstanding()) ORDER_INTENTS.markUnfulfillable(intent);
  runAggression.mockClear();
  runAssetEpochCheck.mockResolvedValue({ changed: false, resolved: false });
  runQuoteMaintenance.mockClear();
  cancelQuotesWhileStale.mockClear();
  cancelQuotesForExpiredEpoch.mockClear();
  STATE.fairValue = null;
  STATE.staleQuoteCheck = null;
  STATE.inventorySeq = null;
  STATE.resolvedEpoch = null;
  STATE.expiredEpoch = null;
  STATE.aggressionBlockedEpoch = null;
  STATE.flatten = null;
  STATE.sharpMovePause = null;
  STATE.pending.clear();
});

afterEach(() => {
  vi.useRealTimers();
});

function context() {
  const localBook = createLocalOrderBookState(1n);
  installBookSnapshot(localBook, {
    assetId: 1n,
    epoch: STATE.epoch,
    seqId: 10n,
    ts: 0n,
    bids: [],
    asks: [],
  });
  STATE.book = buildBookSnapshot(localBook);

  return {
    wallet: {} as never,
    queue: new RuntimeEventQueue(),
    localBook,
    privateStream: {
      seqId: 10n as bigint | null,
      disconnected: false,
      requiredSnapshotSeq: 0n,
      buffered: [] as import("@gammaswap/v2-exchange-sdk").WebSocketMarketUpdate[],
    },
    nextEpochCheck: 2_000_000_000_000,
    epochRefreshRequested: false,
    nextPrivateRefresh: Date.now() + RUNTIME_CFG.PRIVATE_REFRESH_MS,
    balanceRefreshPending: false,
    nextQuote: 0,
    nextAggression: 2_000_000_000_000,
    bookReady: true,
    assetReady: true,
  };
}

describe("coordinator step", () => {
  function stepNow(ctx: ReturnType<typeof context>) {
    ctx.queue.publish({ type: "oracle-state-changed" });
    return runCoordinatorStep(ctx);
  }

  function unknownRequest(kind: "place" | "cancel" | "cancel-replace" = "cancel-replace") {
    const intent = ORDER_INTENTS.getOrCreate({
      kind,
      assetId: "1",
      epoch: 1n,
      slot: "old-bid",
      targetOrderHash: "old",
      side: "buy",
      price: 300_000,
      size: 10,
    });
    ORDER_INTENTS.markAttempted(intent);
    ORDER_INTENTS.markUnknown(intent, "request");
    return intent;
  }

  function saveReceipt(intent: ReturnType<typeof unknownRequest>) {
    intent.recoveryStatus = {
      hash: "request",
      kind:
        intent.kind === "place"
          ? "placement"
          : intent.kind === "cancel"
            ? "cancellation"
            : intent.kind,
      processingStatus: "completed",
      outcome:
        intent.kind === "place"
          ? "rejected"
          : intent.kind === "cancel"
            ? "cancelled"
            : "cancel-replace-failed",
    };
  }

  it.each(["place", "cancel", "cancel-replace"] as const)(
    "wakes at the unknown %s recovery deadline, refreshes, and requotes immediately",
    async (kind) => {
      const ctx = context();
      ctx.nextQuote = Date.now() + 60_000;
      const intent = unknownRequest(kind);
      recoverUnknownOrderIntents.mockImplementationOnce(async () => {
        saveReceipt(intent);
        return true;
      });
      refreshPrivateState.mockImplementationOnce(async () => {
        expect(intent.recoveryStatus).not.toBeNull();
        expect(runQuoteMaintenance).not.toHaveBeenCalled();
        ORDER_INTENTS.markCompleted(intent);
        return 10n;
      });

      const task = runCoordinatorStep(ctx);
      await vi.advanceTimersByTimeAsync(999);
      expect(recoverUnknownOrderIntents).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await task;

      expect(recoverUnknownOrderIntents).toHaveBeenCalledOnce();
      expect(refreshPrivateState).toHaveBeenCalledOnce();
      expect(refreshAccountBalance).not.toHaveBeenCalled();
      expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    },
  );

  it("holds quoting for uncertain results and checks again on the recovery deadline", async () => {
    const ctx = context();
    const intent = unknownRequest();
    recoverUnknownOrderIntents.mockImplementation(async () => {
      intent.nextRecoveryAt = Date.now() + 1_000;
      return false;
    });
    await stepNow(ctx);
    expect(recoverUnknownOrderIntents).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();

    const task = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await task;
    expect(recoverUnknownOrderIntents).toHaveBeenCalledOnce();
    expect(refreshPrivateState).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();

    ctx.queue.publish({ type: "oracle-state-changed" });
    await runCoordinatorStep(ctx);
    expect(recoverUnknownOrderIntents).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it.each(["failure", "conflict"])(
    "retries a saved result after a snapshot %s without refreshing on every event",
    async (failure) => {
      const ctx = context();
      const intent = unknownRequest();
      saveReceipt(intent);
      intent.nextRecoveryAt = Date.now();
      refreshPrivateState.mockResolvedValueOnce(failure === "failure" ? null : 10n);
      await stepNow(ctx);
      expect(refreshPrivateState).toHaveBeenCalledOnce();
      expect(runQuoteMaintenance).not.toHaveBeenCalled();
      expect(intent.nextRecoveryAt).toBe(Date.now() + 1_000);

      ctx.queue.publish({ type: "oracle-state-changed" });
      await runCoordinatorStep(ctx);
      expect(refreshPrivateState).toHaveBeenCalledOnce();

      refreshPrivateState.mockImplementationOnce(async () => {
        ORDER_INTENTS.markCompleted(intent);
        return 10n;
      });
      const retry = runCoordinatorStep(ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      await retry;
      expect(refreshPrivateState).toHaveBeenCalledTimes(2);
      expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    },
  );

  it("coalesces recovered requests, a fill, and scheduled reconciliation into one refresh", async () => {
    const ctx = context();
    const placement = unknownRequest("place");
    const cancellation = unknownRequest("cancel");
    placement.nextRecoveryAt = cancellation.nextRecoveryAt = Date.now();
    ctx.nextPrivateRefresh = 0;
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    recoverUnknownOrderIntents.mockImplementationOnce(async () => {
      saveReceipt(placement);
      saveReceipt(cancellation);
      return true;
    });
    refreshPrivateState.mockImplementationOnce(async () => {
      ORDER_INTENTS.markCompleted(placement);
      ORDER_INTENTS.markCompleted(cancellation);
      return 10n;
    });
    await runCoordinatorStep(ctx);
    expect(recoverUnknownOrderIntents).toHaveBeenCalledOnce();
    expect(refreshPrivateState).toHaveBeenCalledOnce();
    expect(refreshAccountBalance).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
  });

  it("keeps expiry and stale-price cancellations available during recovery", async () => {
    const ctx = context();
    unknownRequest();
    await stepNow(ctx);
    expect(cancelQuotesWhileStale).toHaveBeenCalledOnce();
    STATE.expiredEpoch = 1n;
    ctx.queue.wake();
    ctx.queue.publish({ type: "oracle-state-changed" });
    await runCoordinatorStep(ctx);
    expect(cancelQuotesForExpiredEpoch).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it("does not let an unknown request from an older epoch block current quotes", async () => {
    const ctx = context();
    const old = unknownRequest();
    old.epoch = 0n;
    old.nextRecoveryAt = 0;
    await stepNow(ctx);
    expect(recoverUnknownOrderIntents).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
  });

  it("holds taker submissions while a current request is unknown", async () => {
    const ctx = context();
    RUNTIME_CFG.IS_TAKER = true;
    ctx.nextAggression = 0;
    unknownRequest("place");
    await stepNow(ctx);
    expect(runAggression).not.toHaveBeenCalled();
  });

  it.each(["quotes", "account"] as const)(
    "keeps updating the book while %s work is pending",
    async (stage) => {
      const stepContext = context();
      if (stage === "account") stepContext.nextPrivateRefresh = 0;
      const marketQueue = new RuntimeEventQueue();
      const controller = new AbortController();

      let release!: () => void;
      const pending = new Promise<void>((resolve) => {
        release = resolve;
      });

      const operation = stage === "quotes" ? runQuoteMaintenance : refreshPrivateState;
      operation.mockImplementationOnce(() => pending);

      const marketTask = runMarketDataLoop(
        stepContext,
        marketQueue,
        stepContext.queue,
        controller.signal,
      );

      let finished = false;
      const step = runCoordinatorStep(stepContext).then(() => {
        finished = true;
      });

      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(operation).toHaveBeenCalledOnce();

        marketQueue.publish({
          type: "market",
          update: {
            type: "order",
            assetId: 1n,
            epoch: 1n,
            seqId: 11n,
            data: {
              orderId: "market-order",
              assetId: 1n,
              epoch: 1n,
              side: "buy",
              price: 400_000n,
              size: 1_000_000n,
              arrivalTime: 1n,
              tif: "GTC",
              type: "LIMIT",
            },
          },
        });

        await vi.advanceTimersByTimeAsync(0);

        expect(finished).toBe(false);
        expect(STATE.book?.seqId).toBe(11n);
        expect(STATE.book?.bids[0]?.price).toBe(400_000);
        expect(runQuoteMaintenance).toHaveBeenCalledTimes(stage === "quotes" ? 1 : 0);
      } finally {
        release();
        controller.abort();
        marketQueue.wake();
        await Promise.all([step, marketTask]);
      }
    },
  );

  it("schedules a new quote pass immediately after an interrupted batch", async () => {
    STATE.oracle.stale = false;
    STATE.fairValue = {
      protocolPrice: 500_000,
      probability: 0.5,
      spot: 500_000n,
      strike: 500_000n,
      expiresInSec: 900,
      updatedAtMs: Date.now(),
    };
    runQuoteMaintenance.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 250);
      return "reprice";
    });
    const stepContext = context();

    const promise = runCoordinatorStep(stepContext);
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    expect(refreshPrivateState).not.toHaveBeenCalled();
    expect(stepContext.nextQuote).toBe(Date.now());
    expect(cancelQuotesWhileStale).not.toHaveBeenCalled();
  });

  it("cancels resting quotes when an active batch loses required pricing", async () => {
    STATE.oracle.stale = false;
    STATE.fairValue = {
      protocolPrice: 500_000,
      probability: 0.5,
      spot: 500_000n,
      strike: 500_000n,
      expiresInSec: 900,
      updatedAtMs: Date.now(),
    };
    runQuoteMaintenance.mockImplementationOnce(async () => {
      STATE.oracle.stale = true;
      STATE.fairValue = null;
      return "paused";
    });
    const stepContext = context();

    const promise = runCoordinatorStep(stepContext);
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(cancelQuotesWhileStale).toHaveBeenCalledOnce();
    expect(refreshPrivateState).not.toHaveBeenCalled();
    expect(stepContext.nextQuote).toBeGreaterThan(Date.now());
  });

  it.each([
    [1n, 0],
    [0n, 1],
  ] as const)("reconciles with a sharp-move pause for epoch %s", async (epoch, passes) => {
    const ctx = context();
    ctx.nextPrivateRefresh = 0;
    STATE.sharpMovePause = {
      epoch,
      quietAnchorPrice: 530_000,
      quietUntil: Date.now() - 1,
      sweepInFlight: false,
      needsSweep: false,
      nextSweepAt: 0,
      nextVerificationAt: 0,
      sweepCount: 1,
    };
    ctx.queue.publish({ type: "oracle-state-changed" });
    await runCoordinatorStep(ctx);
    expect(refreshPrivateState).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).toHaveBeenCalledTimes(passes);
  });

  it.each(["clean", "unknown order", "new sweep", "new move", "failed snapshot"] as const)(
    "checks the sharp-move resume boundary with %s",
    async (scenario) => {
      const ctx = context();
      const pause = {
        epoch: STATE.epoch,
        quietAnchorPrice: 530_000,
        quietUntil: Date.now() + 500,
        sweepInFlight: false,
        needsSweep: false,
        nextSweepAt: 0,
        nextVerificationAt: 0,
        sweepCount: 1,
      };
      STATE.sharpMovePause = pause;
      STATE.oracle.stale = false;
      STATE.fairValue = {
        protocolPrice: 530_000,
        probability: 0.53,
        spot: 1n,
        strike: 1n,
        expiresInSec: 900,
        updatedAtMs: Date.now(),
      };
      if (scenario === "unknown order") {
        STATE.ownOrders.orders.set("late", {
          order: {
            id: "late",
            epoch: STATE.epoch,
            price: 500_000,
            size: 1_000_000,
            account: "me",
            time: 0,
            side: "buy",
          },
          status: "submitted",
          submissionPending: false,
          seqId: null,
        });
      }
      refreshPrivateState.mockImplementationOnce(async () => {
        if (scenario === "new sweep") pause.sweepCount++;
        if (scenario === "new move") pause.quietUntil += 1_000;
        return scenario === "failed snapshot" ? null : 10n;
      });
      ctx.nextQuote = Date.now() + 60_000;
      const step = runCoordinatorStep(ctx);
      await vi.advanceTimersByTimeAsync(499);
      expect(refreshPrivateState).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await step;
      expect(refreshPrivateState).toHaveBeenCalledOnce();
      expect(STATE.sharpMovePause).toBe(scenario === "clean" ? null : pause);
      expect(runQuoteMaintenance).toHaveBeenCalledTimes(scenario === "clean" ? 1 : 0);
    },
  );

  it("runs quote maintenance for an active asset", async () => {
    const promise = runCoordinatorStep(context());
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    expect(runAggression).not.toHaveBeenCalled();
  });

  it("wakes quote maintenance when ladder spacing changes", async () => {
    const ctx = context();
    ctx.nextQuote = Date.now() + 60_000;
    const step = runCoordinatorStep(ctx);
    ctx.queue.publish({ type: "quote-settings-changed" });
    await step;

    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "blocks normal orders while flatten mode is active (taker=%s)",
    async (isTaker) => {
      // @ts-ignore
      RUNTIME_CFG.IS_TAKER = isTaker;
      const ctx = context();
      const step = runCoordinatorStep(ctx);
      startFlatten(STATE, ctx.queue, { side: "sell", limitPrice: 400_000, maxSize: 1_000_000 });
      await step;

      expect(STATE.flatten).toMatchObject({ epoch: STATE.epoch, phase: "draining" });
      expect(runQuoteMaintenance).not.toHaveBeenCalled();
      expect(runAggression).not.toHaveBeenCalled();
    },
  );

  it("keeps normal trading paused when the flatten epoch has rolled over", async () => {
    const ctx = context();
    STATE.epoch = 0n;
    startFlatten(STATE, ctx.queue, { side: "sell", limitPrice: 400_000, maxSize: 1_000_000 });
    STATE.epoch = 1n;

    await runCoordinatorStep(ctx);

    expect(STATE.flatten).toMatchObject({ epoch: 0n, phase: "blocked" });
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
    expect(runAggression).not.toHaveBeenCalled();
  });

  it("wakes for reconciliation between quotes and schedules the next refresh from completion", async () => {
    const ctx = context();
    ctx.nextQuote = Date.now() + 60_000;
    refreshPrivateState.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 250));
    });
    const step = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(RUNTIME_CFG.PRIVATE_REFRESH_MS - 1);
    expect(refreshPrivateState).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(251);
    await step;
    expect(refreshPrivateState).toHaveBeenCalledOnce();
    expect(ctx.nextPrivateRefresh).toBe(Date.now() + RUNTIME_CFG.PRIVATE_REFRESH_MS);
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it("uses verified remaining reservations for a self-trade without a balance request", async () => {
    const ctx = context();
    const order = {
      id: "resting",
      size: 7_000_000,
      price: 400_000,
      side: "buy" as const,
      epoch: 1n,
      account: "me",
      time: 0,
    };
    STATE.pending.set(order.id, order);
    Object.assign(STATE.balanceTracking, {
      verified: true,
      snapshotUsable: true,
      snapshot: { txId: 100n, balance: 10_000_000n },
    });
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    await runCoordinatorStep(ctx);
    expect(STATE.baseBal).toBe(7_200_000);
    expect(refreshAccountBalance).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
  });

  it("holds placements when the balance response still precedes the settled fill", async () => {
    const ctx = context();
    STATE.balanceTracking.requiredTxId = 101n;
    refreshAccountBalance.mockImplementationOnce(async () => {
      acceptBalanceSnapshot(STATE.balanceTracking, {
        account: STATE.account,
        ts: Date.now(),
        txId: 100n,
        balance: 10_000_000n,
        pending: 0n,
      });
      return true;
    });
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    await runCoordinatorStep(ctx);
    expect(ctx.balanceRefreshPending).toBe(true);
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it("refreshes only balance for synchronized fills and keeps the reconciliation deadline", async () => {
    const ctx = context();
    const deadline = ctx.nextPrivateRefresh;
    ctx.nextQuote = Date.now() + 60_000;
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    await runCoordinatorStep(ctx);
    expect(refreshAccountBalance).toHaveBeenCalledOnce();
    expect(refreshPrivateState).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    expect(ctx.nextPrivateRefresh).toBe(deadline);
  });

  it("holds placements after a failed balance request and requotes when reconciliation succeeds", async () => {
    const ctx = context();
    refreshAccountBalance.mockResolvedValueOnce(false);
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    await runCoordinatorStep(ctx);
    expect(ctx.nextPrivateRefresh).toBe(Date.now() + 1_000);
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    await runCoordinatorStep(ctx);
    expect(refreshAccountBalance).toHaveBeenCalledOnce();
    expect(refreshPrivateState).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();

    refreshPrivateState.mockResolvedValueOnce(11n);
    const retry = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await retry;
    expect(refreshPrivateState).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
  });

  it("coalesces a due refresh with own fills and a quote pass", async () => {
    const ctx = context();
    refreshPrivateState.mockResolvedValueOnce(11n);
    ctx.nextPrivateRefresh = Date.now();
    ctx.nextQuote = Date.now() + 60_000;
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    ctx.queue.publish({ type: "own-order-changed", epoch: 1n, trade: true });
    await runCoordinatorStep(ctx);
    expect(refreshAccountBalance).not.toHaveBeenCalled();
    expect(refreshPrivateState).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    expect(ctx.nextPrivateRefresh).toBe(Date.now() + RUNTIME_CFG.PRIVATE_REFRESH_MS);
  });

  it.each([
    { assetId: 1n, epoch: 1n, passes: 1 },
    { assetId: 2n, epoch: 1n, passes: 0 },
    { assetId: 1n, epoch: 0n, passes: 0 },
  ])(
    "handles book price changes for asset $assetId and epoch $epoch",
    async ({ assetId, epoch, passes }) => {
      const ctx = context();
      ctx.nextQuote = Date.now() + 60_000;
      ctx.queue.publish({ type: "book-price-changed", assetId, epoch });
      ctx.queue.publish({ type: "book-price-changed", assetId, epoch });
      await runCoordinatorStep(ctx);
      expect(runQuoteMaintenance).toHaveBeenCalledTimes(passes);
      expect(refreshPrivateState).not.toHaveBeenCalled();
    },
  );

  it("cancels resting quotes while the reference price is stale", async () => {
    const promise = runCoordinatorStep(context());
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(cancelQuotesWhileStale).toHaveBeenCalledOnce();
  });

  it("clears the stale retry deadline and resumes quoting on fresh pricing", async () => {
    STATE.staleQuoteCheck = { epoch: STATE.epoch, nextCheckAt: Date.now() + 1_000 };
    STATE.oracle.stale = false;
    STATE.fairValue = {
      protocolPrice: 500_000,
      probability: 0.5,
      spot: 1n,
      strike: 1n,
      expiresInSec: 60,
      updatedAtMs: Date.now(),
    };

    const promise = runCoordinatorStep(context());
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(cancelQuotesWhileStale).not.toHaveBeenCalled();
    expect(STATE.staleQuoteCheck).toBeNull();
    expect(runQuoteMaintenance).toHaveBeenCalledOnce();
  });

  it("does not run trading loops for a resolved asset", async () => {
    STATE.asset = asset(true);

    const promise = runCoordinatorStep(context());
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(runQuoteMaintenance).not.toHaveBeenCalled();
    expect(runAggression).not.toHaveBeenCalled();
  });

  it("discovers expiry on a quiet stream and retries one second after a slow lookup finishes", async () => {
    const ctx = context();
    ctx.nextEpochCheck = Date.now() + 1_000;
    ctx.nextQuote = Date.now() + 60_000;
    STATE.asset!.expiration = BigInt(ctx.nextEpochCheck / 1_000);
    runAssetEpochCheck.mockImplementationOnce(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1_500));
      return { changed: false, resolved: false };
    });

    const first = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(999);
    expect(runAssetEpochCheck).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(cancelQuotesForExpiredEpoch).toHaveBeenCalledOnce();
    expect(runAssetEpochCheck).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_500);
    await first;

    const retry = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(999);
    expect(runAssetEpochCheck).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1);
    await retry;
    expect(runAssetEpochCheck).toHaveBeenCalledTimes(2);
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
    expect(runAggression).not.toHaveBeenCalled();
  });

  it("cancels stale quotes on a local tick while the epoch and WebSocket are quiet", async () => {
    const ctx = context();
    ctx.nextEpochCheck = Date.now();
    ctx.nextQuote = Date.now() + 60_000;
    STATE.oracle.stale = false;
    STATE.fairValue = {
      protocolPrice: 500_000,
      probability: 0.5,
      spot: 500_000n,
      strike: 500_000n,
      expiresInSec: 900,
      updatedAtMs: Date.now() - RUNTIME_CFG.FAIR_VALUE_STALE_MS,
    };

    const fresh = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(0);
    await fresh;
    expect(cancelQuotesWhileStale).not.toHaveBeenCalled();

    const stale = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await stale;
    expect(cancelQuotesWhileStale).toHaveBeenCalledOnce();
    expect(runAssetEpochCheck).not.toHaveBeenCalled();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it("ignores the inactive mode's expired timer", async () => {
    const stepContext = context();
    stepContext.nextQuote = Date.now() + 60_000;
    stepContext.nextAggression = 0;
    let finished = false;
    const step = runCoordinatorStep(stepContext).then(() => {
      finished = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(finished).toBe(false);

    stepContext.queue.publish({ type: "oracle-state-changed" });
    await step;
    expect(finished).toBe(true);
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it.each([
    { id: 9001n, cursor: 10n, side: "buy", expected: 12_000_000, expectedSeq: 11n },
    { id: 9001n, cursor: 10n, side: "sell", expected: 8_000_000, expectedSeq: 11n },
    { id: 9001n, cursor: 11n, side: "buy", expected: 10_000_000, expectedSeq: 11n },
    { id: 0n, cursor: 10n, side: "buy", expected: 10_000_000, expectedSeq: 10n },
    { id: undefined, cursor: 10n, side: "buy", expected: 10_000_000, expectedSeq: 10n },
    { id: 9001n, cursor: null, side: "buy", expected: 10_000_000, expectedSeq: undefined },
  ])("accounts for a known fill once with its snapshot boundary: %s", async (scenario) => {
    const stepContext = context();
    STATE.invBase = 10_000_000;
    STATE.inventorySeq = scenario.cursor == null ? null : { epoch: 1n, seqId: scenario.cursor };
    registerOwnOrder({
      id: "own-order",
      side: scenario.side as "buy" | "sell",
      price: 400_000,
      size: 10_000_000,
      epoch: 1n,
      account: "account",
      time: 1,
    });

    const event = {
      type: "market",
      update: {
        type: "trade",
        assetId: 1n,
        epoch: 1n,
        seqId: 11n,
        data: {
          id: scenario.id,
          orderId: "own-order",
          fill: 2_000_000n,
          fillPrice: 400_000n,
        },
      },
    } as any;
    // The public snapshot already includes this trade.
    stepContext.localBook.seqId = 11n;
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    const task = runMarketDataLoop(stepContext, market, stepContext.queue, controller.signal);
    try {
      market.publish(event);
      market.publish(event);
      await vi.advanceTimersByTimeAsync(0);
      expect(STATE.invBase).toBe(scenario.expected);
      expect(STATE.inventorySeq?.seqId).toBe(scenario.expectedSeq);
      expect(STATE.pending.get("own-order")?.size).toBe(8_000_000);
      if (scenario.id === undefined || scenario.cursor === null)
        expect(stepContext.privateStream.seqId).toBeNull();
      await runCoordinatorStep(stepContext);
      const recovery = scenario.id === undefined || scenario.cursor === null;
      expect(refreshPrivateState).toHaveBeenCalledTimes(recovery ? 1 : 0);
      expect(refreshAccountBalance).toHaveBeenCalledTimes(recovery ? 0 : 1);
      expect(STATE.invBase).toBe(scenario.expected);
    } finally {
      controller.abort();
      market.wake();
      await task;
    }
  });

  it("skips current-asset polling on healthy ticks and coalesces recovery requests", async () => {
    const ctx = context();
    ctx.nextEpochCheck = Date.now();
    ctx.epochRefreshRequested = true;
    ctx.queue.publish({ type: "oracle-state-changed" });
    await runCoordinatorStep(ctx);
    for (let i = 0; i < 3; i++) {
      const step = runCoordinatorStep(ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      await step;
    }
    expect(runAssetEpochCheck).toHaveBeenCalledOnce();
    ctx.queue.publish({ type: "market-resync", reason: "reconnect" });
    ctx.queue.publish({ type: "market-resync", reason: "gap" });
    await runCoordinatorStep(ctx);
    const recovery = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await recovery;
    expect(runAssetEpochCheck).toHaveBeenCalledTimes(2);
  });

  it("runs settlement alone when an older epoch resolves during healthy trading", async () => {
    const ctx = context();
    STATE.settlingEpochs.set(0n, { state: createInitialState(), streamSeq: null });
    try {
      ctx.queue.publish({ type: "market-resolved", epoch: 0n });
      await runCoordinatorStep(ctx);
      expect(reconcileSettlingEpochs).toHaveBeenCalledOnce();
      const tick = runCoordinatorStep(ctx);
      await vi.advanceTimersByTimeAsync(1_000);
      await tick;
      expect(reconcileSettlingEpochs).toHaveBeenCalledTimes(2);
      expect(runAssetEpochCheck).not.toHaveBeenCalled();
    } finally {
      STATE.settlingEpochs.delete(0n);
    }
  });

  it("retries discovery while HTTP lags a higher WebSocket epoch", async () => {
    const ctx = context();
    Object.assign(ctx.privateStream, { newestObservedEpoch: 2n });
    ctx.nextEpochCheck = Date.now();
    ctx.queue.publish({ type: "newer-epoch-observed", epoch: 2n });
    await runCoordinatorStep(ctx);
    const retry = runCoordinatorStep(ctx);
    await vi.advanceTimersByTimeAsync(1_000);
    await retry;
    expect(runAssetEpochCheck).toHaveBeenCalledTimes(2);
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it("forces an immediate epoch check on a resolution notification", async () => {
    const stepContext = context();
    STATE.resolvedEpoch = 1n;
    stepContext.localBook.closed = true;
    stepContext.queue.publish({ type: "market-resolved", epoch: 1n });

    await runCoordinatorStep(stepContext);

    expect(runAssetEpochCheck).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
    expect(stepContext.bookReady).toBe(false);
  });

  it("closes and refreshes an epoch when REST reports resolution before WebSocket", async () => {
    const stepContext = context();
    stepContext.nextEpochCheck = 0;
    stepContext.epochRefreshRequested = true;
    runAssetEpochCheck.mockImplementationOnce(async () => {
      STATE.asset = asset(true);
      return { changed: false, resolved: true };
    });
    apiGetBook.mockResolvedValueOnce({
      assetId: 1n,
      epoch: 1n,
      seqId: 0n,
      ts: 0n,
      bids: [],
      asks: [],
    });

    const step = runCoordinatorStep(stepContext);
    await vi.advanceTimersByTimeAsync(0);
    await step;

    expect(apiGetBook).toHaveBeenCalledWith(1n);
    expect(stepContext.localBook.closed).toBe(true);
    expect(STATE.resolvedEpoch).toBe(1n);
    expect(STATE.book).toBeNull();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
  });

  it("runs aggression but not quote maintenance in taker mode", async () => {
    // @ts-ignore
    RUNTIME_CFG.IS_TAKER = true;
    const takerContext = context();
    takerContext.nextQuote = 0;
    takerContext.nextAggression = 0;

    const promise = runCoordinatorStep(takerContext);
    await vi.advanceTimersByTimeAsync(0);
    await promise;

    expect(runAggression).toHaveBeenCalledOnce();
    expect(runQuoteMaintenance).not.toHaveBeenCalled();
    expect(refreshPrivateState).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "handles an oracle notification before the quote deadline with stale=%s",
    async (stale) => {
      STATE.oracle.stale = stale;
      STATE.fairValue = {
        protocolPrice: 500_000,
        probability: 0.5,
        spot: 500_000n,
        strike: 500_000n,
        expiresInSec: 900,
        updatedAtMs: Date.now(),
      };

      const stepContext = context();
      stepContext.nextQuote = Date.now() + 60_000;

      // Multiple notifications in one batch must produce at most one pass.
      stepContext.queue.publish({ type: "oracle-state-changed" });
      stepContext.queue.publish({ type: "oracle-state-changed" });

      await runCoordinatorStep(stepContext);

      expect(runQuoteMaintenance).toHaveBeenCalledTimes(stale ? 0 : 1);
      expect(refreshPrivateState).not.toHaveBeenCalled();
      expect(cancelQuotesWhileStale).toHaveBeenCalledTimes(stale ? 1 : 0);
      expect(runAggression).not.toHaveBeenCalled();
    },
  );
});

describe("maker quote triggers from market updates", () => {
  function place(seqId: bigint, side: "buy" | "sell", price: bigint): WebSocketOrderUpdate {
    return {
      type: "order",
      assetId: 1n,
      epoch: 1n,
      seqId,
      data: {
        orderId: `order-${seqId}`,
        assetId: 1n,
        epoch: 1n,
        side,
        price,
        size: 1_000_000n,
        arrivalTime: seqId,
        tif: "GTC",
        type: "LIMIT",
      },
    };
  }

  function fill(order: WebSocketOrderUpdate, size: bigint): WebSocketTradeUpdate {
    return {
      ...order,
      type: "trade",
      seqId: 14n,
      data: { ...order.data, id: 1n, fill: size, fillPrice: order.data.price },
    };
  }

  function cancel(seqId: bigint, order: WebSocketOrderUpdate): WebSocketCancelUpdate {
    return {
      type: "cancel",
      assetId: 1n,
      epoch: 1n,
      seqId,
      data: {
        assetId: 1n,
        epoch: 1n,
        orderId: `cancel-${seqId}`,
        cancelId: order.data.orderId,
        arrivalTime: seqId,
      },
    };
  }

  const ownBid = place(11n, "buy", 500_000n);
  const externalBid = place(12n, "buy", 490_000n);
  const externalAsk = place(13n, "sell", 520_000n);
  const improvedBid = place(14n, "buy", 510_000n);

  it.each([
    {
      name: "public partial fill at the best ask",
      updates: [fill(externalAsk, 250_000n)],
      pricesChanged: false,
      ownFill: 0,
    },
    { name: "improved displayed bid", updates: [improvedBid], pricesChanged: true, ownFill: 0 },
    {
      name: "cancellation of the last ask",
      updates: [cancel(14n, externalAsk)],
      pricesChanged: true,
      ownFill: 0,
    },
    {
      name: "external bid improves behind our bid",
      updates: [place(14n, "buy", 495_000n)],
      pricesChanged: true,
      ownFill: 0,
    },
    {
      name: "prices return to their starting values in one drain",
      updates: [improvedBid, cancel(15n, improvedBid)],
      pricesChanged: false,
      ownFill: 0,
    },
    {
      name: "own partial fill at unchanged prices",
      updates: [fill(ownBid, 250_000n)],
      pricesChanged: false,
      ownFill: 250_000,
    },
    {
      name: "own full fill moves the best bid",
      updates: [fill(ownBid, 1_000_000n)],
      pricesChanged: true,
      ownFill: 1_000_000,
    },
  ])("$name", async ({ updates, pricesChanged, ownFill }) => {
    const ctx = context();
    ctx.nextQuote = Date.now() + 60_000;
    const startingInventory = STATE.invBase;
    STATE.inventorySeq = { epoch: 1n, seqId: 10n };
    registerOwnOrder({
      id: ownBid.data.orderId,
      epoch: 1n,
      side: "buy",
      price: 500_000,
      size: 1_000_000,
      time: 11,
      account: "me",
    });
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    const task = runMarketDataLoop(ctx, market, ctx.queue, controller.signal);
    try {
      for (const update of [ownBid, externalBid, externalAsk])
        market.publish({ type: "market", update });
      await vi.advanceTimersByTimeAsync(0);
      ctx.queue.drain(); // Discard notifications from establishing the initial book.

      const notifications = vi.spyOn(ctx.queue, "publish");
      const step = runCoordinatorStep(ctx);
      for (const update of updates) market.publish({ type: "market", update });
      await vi.advanceTimersByTimeAsync(0);
      ctx.queue.wake(); // Finish a quiet step without advancing the quote deadline.
      await step;

      expect(STATE.book?.seqId).toBe(updates[updates.length - 1].seqId);
      expect(STATE.invBase).toBe(startingInventory + ownFill);
      const events = notifications.mock.calls.map(([event]) => event.type);
      expect(events).toEqual([
        ...(ownFill ? ["own-order-changed"] : []),
        ...(pricesChanged ? ["book-price-changed"] : []),
      ]);
      expect(runQuoteMaintenance).toHaveBeenCalledTimes(pricesChanged || ownFill ? 1 : 0);
      expect(refreshPrivateState).not.toHaveBeenCalled();
      expect(refreshAccountBalance).toHaveBeenCalledTimes(ownFill ? 1 : 0);
    } finally {
      controller.abort();
      market.wake();
      await task;
      STATE.invBase = startingInventory;
    }
  });
});

describe("market-data snapshot recovery", () => {
  function order(seqId: bigint, price = 400_000n) {
    return {
      type: "market",
      update: {
        type: "order",
        assetId: 1n,
        epoch: 1n,
        seqId,
        data: {
          orderId: `order-${seqId}`,
          side: "buy",
          price,
          size: 1_000_000n,
          arrivalTime: 1n,
          epoch: 1n,
        },
      },
    } as any;
  }

  it("announces each newer epoch once without applying its updates to the current book", async () => {
    const ctx = context();
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    const task = runMarketDataLoop(ctx, market, ctx.queue, controller.signal);
    try {
      for (const epoch of [2n, 2n, 3n, 2n]) {
        const event = order(11n);
        event.update.epoch = event.update.data.epoch = epoch;
        market.publish(event);
      }
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.queue.drain()).toEqual([
        { type: "newer-epoch-observed", epoch: 2n },
        { type: "newer-epoch-observed", epoch: 3n },
      ]);
      expect(ctx.privateStream).toMatchObject({ newestObservedEpoch: 3n, seqId: 10n });
      expect(STATE.book).toMatchObject({ epoch: 1n, seqId: 10n });
    } finally {
      controller.abort();
      market.wake();
      await task;
    }
  });

  it("publishes one price change per drain when the external best moves behind our bid", async () => {
    const ctx = context();
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    registerOwnOrder({
      id: "order-11",
      epoch: 1n,
      side: "buy",
      price: 500_000,
      size: 1_000_000,
      time: 1,
      account: "me",
    });
    const task = runMarketDataLoop(ctx, market, ctx.queue, controller.signal);
    const notification = { type: "book-price-changed", assetId: 1n, epoch: 1n };
    try {
      market.publish(order(11n, 500_000n));
      market.publish(order(12n, 400_000n));
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.queue.drain().filter((e) => e.type === "book-price-changed")).toEqual([
        notification,
      ]);

      market.publish(order(13n, 410_000n));
      market.publish(order(14n, 420_000n));
      await vi.advanceTimersByTimeAsync(0);
      expect(STATE.book?.bids[0]?.price).toBe(500_000);
      expect(ctx.queue.drain()).toEqual([notification]);

      market.publish(order(15n, 390_000n));
      await vi.advanceTimersByTimeAsync(0);
      expect(STATE.book?.seqId).toBe(15n);
      expect(ctx.queue.drain()).toEqual([]);

      const resting = order(15n, 390_000n).update;
      market.publish({
        type: "market",
        update: {
          ...resting,
          type: "trade",
          seqId: 16n,
          data: { ...resting.data, id: 1n, fill: 500_000n, fillPrice: resting.data.price },
        },
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(ctx.localBook.orders.get("order-15")?.size).toBe(500_000);
      expect(ctx.queue.drain()).toEqual([]);
    } finally {
      controller.abort();
      market.wake();
      await task;
    }
  });

  it.each([true, false])(
    "replays a fill across different snapshot boundaries (position behind=%s)",
    (positionBehind) => {
      const ctx = context();
      ctx.localBook.seqId = 105n;
      ctx.privateStream.seqId = null;
      const data = { ...order(103n).update.data, orderId: "mine" };
      registerOwnOrder({
        id: "mine",
        epoch: 1n,
        side: "buy",
        price: 400_000,
        size: 1_000_000,
        time: 1,
        account: "me",
      });
      const orderSeq = positionBehind ? 105n : 102n;
      reconcileOwnOrderSnapshot({
        assetId: 1n,
        epoch: 1n,
        seqId: orderSeq,
        ts: 0n,
        buys: [
          {
            id: "mine",
            epoch: 1n,
            side: "buy",
            price: 400_000,
            size: positionBehind ? 750_000 : 1_000_000,
            time: 1,
            account: "me",
          },
        ],
        sells: [],
      });
      STATE.inventorySeq = { epoch: 1n, seqId: positionBehind ? 102n : 105n };
      STATE.invBase = positionBehind ? 0 : 250_000;
      const trade = {
        type: "trade" as const,
        assetId: 1n,
        epoch: 1n,
        seqId: 104n,
        data: { ...data, id: 1n, fill: 250_000n },
      };
      ctx.privateStream.buffered.push(order(103n).update, trade, trade, order(105n).update);
      expect(recoverPrivateStream(ctx, 102n, ctx.queue)).toBe(true);
      expect(STATE.invBase).toBe(250_000);
      expect(STATE.pending.get("mine")?.size).toBe(750_000);
      expect(ctx.privateStream.seqId).toBe(105n);
    },
  );

  it("requires the position to cover a fill whose ownership was lost before startup", () => {
    const ctx = context();
    ctx.privateStream.seqId = null;
    ctx.localBook.seqId = 11n;
    STATE.inventorySeq = { epoch: 1n, seqId: 10n };
    reconcileOwnOrderSnapshot({ assetId: 1n, epoch: 1n, seqId: 11n, ts: 0n, buys: [], sells: [] });
    ctx.privateStream.buffered.push({
      ...order(11n).update,
      type: "trade",
      data: { ...order(11n).update.data, id: 1n, fill: 100_000n },
    });
    expect(recoverPrivateStream(ctx, 10n, ctx.queue)).toBe(false);
    STATE.inventorySeq.seqId = 11n;
    expect(recoverPrivateStream(ctx, 11n, ctx.queue)).toBe(true);
  });

  it("pauses placements until snapshots cover a gap after reconnect", async () => {
    const ctx = context();
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    const task = runMarketDataLoop(ctx, market, ctx.queue, controller.signal);
    try {
      market.publish({ type: "market-disconnected" });
      await vi.advanceTimersByTimeAsync(0);
      await runCoordinatorStep(ctx);
      expect(refreshPrivateState).not.toHaveBeenCalled();
      expect(runQuoteMaintenance).not.toHaveBeenCalled();
      market.publish(order(15n));
      await vi.advanceTimersByTimeAsync(0);
      apiGetBook.mockResolvedValue({
        assetId: 1n,
        epoch: 1n,
        seqId: 15n,
        ts: 0n,
        bids: [],
        asks: [],
      });
      refreshPrivateState.mockResolvedValueOnce(12n);
      await runCoordinatorStep(ctx);
      expect(ctx.privateStream.seqId).toBeNull();
      expect(runQuoteMaintenance).not.toHaveBeenCalled();
      refreshPrivateState.mockResolvedValueOnce(14n);
      ctx.nextQuote = 0;
      const step = runCoordinatorStep(ctx);
      await vi.advanceTimersByTimeAsync(0);
      await step;
      expect(ctx.privateStream.seqId).toBe(15n);
      expect(runQuoteMaintenance).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      market.wake();
      await task;
    }
  });

  it("keeps a resolution terminal through an in-flight snapshot and retirement reset", async () => {
    const stepContext = context();
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    const task = runMarketDataLoop(stepContext, market, stepContext.queue, controller.signal);
    let resolveSnapshot!: (value: unknown) => void;
    apiGetBook.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    const refresh = resyncBook(stepContext.localBook);

    try {
      market.publish(order(11n));
      market.publish({
        type: "market",
        update: {
          type: "resolution",
          assetId: 1n,
          epoch: 1n,
          seqId: 12n,
          data: {},
        },
      } as any);
      await vi.advanceTimersByTimeAsync(0);

      expect(STATE.resolvedEpoch).toBe(1n);
      expect(stepContext.localBook.closed).toBe(true);
      expect(stepContext.localBook.buffered).toEqual([]);
      expect(stepContext.queue.drain()).toContainEqual({ type: "market-resolved", epoch: 1n });

      resolveSnapshot({ assetId: 1n, epoch: 1n, seqId: 10n, ts: 0n, bids: [], asks: [] });
      expect(await refresh).toBe(true);
      expect(STATE.book).toBeNull();

      apiGetBook.mockResolvedValueOnce({
        assetId: 1n,
        epoch: 1n,
        seqId: 0n,
        ts: 0n,
        bids: [],
        asks: [],
      });
      expect(await resyncBook(stepContext.localBook)).toBe(true);
      expect(stepContext.localBook.seqId).toBe(0n);
      expect(stepContext.localBook.closed).toBe(true);

      STATE.epoch = 2n;
      STATE.asset = { ...asset(), epoch: 2n };
      apiGetBook.mockResolvedValueOnce({
        assetId: 1n,
        epoch: 2n,
        seqId: 0n,
        ts: 0n,
        bids: [],
        asks: [],
      });
      expect(await resyncBook(stepContext.localBook)).toBe(true);
      expect(stepContext.localBook.closed).toBe(false);
      expect(STATE.book?.epoch).toBe(2n);
    } finally {
      controller.abort();
      market.wake();
      await task;
    }
  });

  it("rejects an in-flight snapshot invalidated by a stream sequence regression", async () => {
    const stepContext = context();
    const market = new RuntimeEventQueue();
    const controller = new AbortController();
    const task = runMarketDataLoop(stepContext, market, stepContext.queue, controller.signal);
    let resolveSnapshot!: (value: unknown) => void;
    apiGetBook.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveSnapshot = resolve;
        }),
    );
    const refresh = resyncBook(stepContext.localBook);

    try {
      market.publish(order(12n));
      market.publish(order(11n));
      await vi.advanceTimersByTimeAsync(0);

      resolveSnapshot({ assetId: 1n, epoch: 1n, seqId: 10n, ts: 0n, bids: [], asks: [] });
      expect(await refresh).toBe(false);
      expect(STATE.book).toBeNull();
      expect(stepContext.localBook.buffered.map((update) => update.seqId)).toEqual([11n]);

      apiGetBook.mockResolvedValueOnce({
        assetId: 1n,
        epoch: 1n,
        seqId: 10n,
        ts: 0n,
        bids: [],
        asks: [],
      });
      expect(await resyncBook(stepContext.localBook)).toBe(true);
      expect(STATE.book?.seqId).toBe(11n);
    } finally {
      controller.abort();
      market.wake();
      await task;
    }
  });
});
