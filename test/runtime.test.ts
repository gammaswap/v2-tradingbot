import { encodeAssetId } from "../src/utils/assetIdUtils.js";
import { RuntimeEventQueue } from "../src/runtime/events.js";
import { createLocalOrderBookState, installBookSnapshot } from "../src/runtime/orderbookReducer.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZeroHash } from "ethers";
import { HttpResponseError, TimeInForce } from "@gammaswap/v2-exchange-sdk";
import { performance } from "node:perf_hooks";
import { Logger } from "../src/utils/logger.js";
import type { OrderStatusResponse } from "@gammaswap/v2-exchange-sdk";
import type { ApiAssetResponse, PendingOrder } from "../src/utils/types.js";

const apiGetAsset = vi.fn();
const apiGetAssetAtEpoch = vi.fn();
const apiGetBalance = vi.fn();
const apiGetPending = vi.fn();
const apiGetPosition = vi.fn();
const apiGetOrderStatus = vi.fn();
const apiGetClaimable = vi.fn();
const apiClaim = vi.fn();
const apiCancelOrder = vi.fn();
const apiSendOrder = vi.fn();
const apiCancelReplaceOrder = vi.fn();

vi.mock("../src/api/api.js", () => ({
  apiGetAsset,
  apiGetAssetAtEpoch,
  apiGetBalance,
  apiGetPending,
  apiGetPosition,
  apiGetOrderStatus,
  apiGetClaimable,
  apiClaim,
  apiCancelOrder,
  apiSendOrder,
  apiCancelReplaceOrder,
}));

const { subscribePrice } = vi.hoisted(() => ({ subscribePrice: vi.fn() }));
vi.mock("@gammaswap/v2-exchange-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@gammaswap/v2-exchange-sdk")>()),
  createOracleWebSocketClient: () => ({ subscribePrice, close: vi.fn() }),
}));

const { startOracleFeed } = await import("../src/runtime/oracle.js");
const { runCoordinatorStep } = await import("../src/runtime/coordinator.js");
const { ExternalTopOfBookSubscription } = await import("../src/runtime/externalTopOfBook.js");
const { createPredictQuoteFilterFromEnv } = await import("../src/app/predictQuoteFilterFromEnv.js");
const { SharpMoveProtection } = await import("../src/runtime/sharpMove.js");
const { runMarketDataLoop } = await import("../src/runtime/marketData.js");
const { STATE, startFlatten } = await import("../src/runtime/state.js");
const {
  cancelAllOrders,
  cancelAllOpenOrdersOnShutdown,
  cancelQuotesWhileStale,
  cancelQuotesForExpiredEpoch,
  reconcileOrderIntents,
  recoverUnknownOrderIntents,
  refreshPrivateState,
  runAssetEpochCheck,
  runAggression,
  runFlattenClose,
  runQuoteMaintenance,
} = await import("../src/runtime/loops.js");
const { ORDER_INTENTS } = await import("../src/runtime/orderIntent.js");
const { markFairValueStale, updateFairValueFromOracle } =
  await import("../src/runtime/fairValue.js");
const { createBotContext, runWithBotContext } = await import("../src/runtime/context.js");
const { getOrderKey } = await import("../src/utils/utils.js");

function asset(epoch: bigint, overrides: Partial<ApiAssetResponse> = {}): ApiAssetResponse {
  return {
    assetId: 123n,
    epoch,
    registered: true,
    expiration: 1_700_000_900n + epoch * 900n,
    assetType: 2n,
    strikePrice: 500_000n + epoch,
    resolutionPrice: 0n,
    isResolved: false,
    ledger: "0xledger",
    ...overrides,
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(1_700_000_000_000);
  STATE.asset = asset(4n);
  STATE.epoch = 4n;
  STATE.book = {
    assetId: 123n,
    epoch: 4n,
    seqId: 1n,
    ts: 1n,
    bids: [],
    asks: [],
  };
  STATE.fairValue = null;
  STATE.staleQuoteCheck = null;
  STATE.quoteModel = null;
  STATE.oracle.price = null;
  STATE.inventorySeq = null;
  STATE.resolvedEpoch = null;
  STATE.expiredEpoch = null;
  STATE.aggressionBlockedEpoch = null;
  STATE.settlingEpochs.clear();
  apiGetAssetAtEpoch.mockReset().mockResolvedValue(asset(4n, { isResolved: true }));
  apiGetAsset.mockReset();
  apiGetBalance.mockReset();
  apiGetPending.mockReset();
  apiGetPosition.mockReset();
  apiGetOrderStatus.mockReset();
  apiGetClaimable.mockReset();
  apiClaim.mockReset();
  apiCancelOrder.mockReset();
  apiSendOrder.mockReset();
  apiCancelReplaceOrder.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("private refresh timing", () => {
  it.each(["applied", "network-error", "stale-position", "rollover"])(
    "records the full refresh duration and snapshot outcome: %s",
    async (outcome) => {
      const bot = createBotContext({ ASSET_ID: "123" });
      bot.state.epoch = 4n;
      if (outcome === "stale-position") bot.state.inventorySeq = { epoch: 4n, seqId: 11n };
      const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      let elapsed = 0;
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const balance = { balance: 100_000_000n, pending: 0n, txId: 1n };
      let resolve!: (value: typeof balance) => void;
      let reject!: (reason: Error) => void;
      apiGetBalance.mockReturnValue(
        new Promise<typeof balance>((done, fail) => {
          resolve = done;
          reject = fail;
        }),
      );
      apiGetPending.mockResolvedValue({
        assetId: 123n,
        epoch: 4n,
        seqId: 10n,
        buys: [],
        sells: [],
      });
      apiGetPosition.mockResolvedValue({
        assetId: 123n,
        epoch: 4n,
        bookSeqId: 10n,
        txId: 1n,
        size: 5_000_000n,
        side: false,
      });
      const refresh = runWithBotContext(bot, () =>
        refreshPrivateState({ address: "account" } as never),
      );
      expect(debug).not.toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation: "private-state-refresh",
        }),
      );
      elapsed = 350;
      if (outcome === "rollover") bot.state.epoch = 5n;
      if (outcome === "network-error") reject(new Error("network"));
      else resolve(balance);
      await expect(refresh).resolves.toBe(outcome === "applied" ? 10n : null);
      expect(debug).toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation: "private-state-refresh",
          assetId: "123",
          epoch: "4",
          durationMs: 350,
          outcome: "returned",
          snapshotApplied: outcome === "applied",
        }),
      );
      if (outcome === "applied") expect(bot.state.invBase).toBe(5_000_000);
    },
  );
});

describe("cancellation rejection logging", () => {
  it.each([
    new HttpResponseError(400, "Bad Request", { error: "INVALID_ORDER" }),
    new Error("network"),
  ])("logs available structured details without changing recovery: %s", async (error) => {
    const bot = createBotContext({ ASSET_ID: "123" });
    bot.state.epoch = 4n;
    bot.state.pending.set("target", {
      id: "target",
      epoch: 4n,
      side: "buy",
      price: 400_000,
      size: 1_000_000,
      time: 0,
    });
    const intent = bot.orderIntents.getOrCreate({
      kind: "cancel",
      assetId: "123",
      epoch: 4n,
      slot: "target",
      targetOrderHash: "target",
    });
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    apiCancelOrder.mockRejectedValue(error);
    await expect(
      runWithBotContext(bot, () =>
        reconcileOrderIntents({} as never, {
          seqId: 1n,
          disconnected: false,
          requiredSnapshotSeq: 0n,
          buffered: [],
        }),
      ),
    ).resolves.toBe(false);
    expect(warn).toHaveBeenCalledWith(
      "failed to cancel id: target, error:",
      error.message,
      error instanceof HttpResponseError
        ? { status: 400, response: { error: "INVALID_ORDER" } }
        : undefined,
    );
    expect(intent.status).toBe("unknown");
    expect(bot.state.pending.has("target")).toBe(true);
    expect(bot.orderIntents.getOutstanding()).toEqual([intent]);
  });
});

describe("asset epoch lifecycle", () => {
  it.each([false, true])(
    "preserves oracle freshness across an epoch change with stale=%s",
    async (stale) => {
      const receivedAtMs = 1_700_000_000_000;
      vi.setSystemTime(receivedAtMs);
      updateFairValueFromOracle(500_500n, 1_700_000_000n);
      if (stale) markFairValueStale();
      vi.setSystemTime(receivedAtMs + 20_000);
      const oracleBefore = { ...STATE.oracle };
      apiGetAsset.mockResolvedValue(
        asset(5n, {
          strikePrice: 500_600n,
          expiration: 1_700_001_800n,
        }),
      );
      apiGetClaimable.mockResolvedValue({ claimable: 0n });
      apiGetPending.mockResolvedValue({ buys: [], sells: [] });

      const result = await runAssetEpochCheck({} as never);

      expect(result.changed).toBe(true);
      expect(STATE.epoch).toBe(5n);
      expect(STATE.oracle).toEqual(oracleBefore);
      if (stale) {
        expect(STATE.fairValue).toBeNull();
      } else {
        expect(STATE.fairValue).toMatchObject({
          strike: 500_600n,
          expiresInSec: 1_780,
          updatedAtMs: receivedAtMs,
        });
      }
    },
  );

  it("refreshes the current asset without deriving values from resolution", async () => {
    const current = asset(4n, {
      strikePrice: 612_345n,
      expiration: 1_700_123_456n,
      resolutionPrice: 0n,
      isResolved: false,
    });
    apiGetAsset.mockResolvedValue(current);

    const result = await runAssetEpochCheck({} as never);

    expect(result).toEqual({ changed: false, resolved: false });
    expect(STATE.asset).toStrictEqual(current);
    expect(STATE.asset?.strikePrice).toBe(612_345n);
    expect(STATE.asset?.expiration).toBe(1_700_123_456n);
    expect(apiClaim).not.toHaveBeenCalled();
  });

  it("moves to the API-provided next epoch and claims the previous position", async () => {
    STATE.resolvedEpoch = 4n;
    apiGetAsset.mockResolvedValue(
      asset(5n, {
        strikePrice: 700_000n,
        expiration: 1_700_005_400n,
      }),
    );
    apiGetClaimable.mockResolvedValue({ claimable: 1n });
    apiGetPending.mockResolvedValue({ buys: [], sells: [] });

    const promise = runAssetEpochCheck({} as never);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;

    expect(result).toEqual({ changed: true, resolved: false });
    expect(apiClaim).toHaveBeenCalledWith(expect.anything(), 4n);
    expect(STATE.epoch).toBe(5n);
    expect(STATE.asset?.strikePrice).toBe(700_000n);
  });

  it("advances the epoch while another asset on the account holds pending balance", async () => {
    apiGetAsset.mockResolvedValue(asset(5n));
    apiGetClaimable.mockResolvedValue({ claimable: 0n });
    apiGetBalance.mockResolvedValue({ pending: 50_000_000n });
    apiGetPending.mockResolvedValue({ buys: [], sells: [] });

    const promise = runAssetEpochCheck({} as never);
    await vi.advanceTimersByTimeAsync(2_000);
    const result = await promise;

    expect(result).toEqual({ changed: true, resolved: false });
    expect(apiGetPending).not.toHaveBeenCalled();
    expect(apiCancelOrder).not.toHaveBeenCalled();
    expect(STATE.epoch).toBe(5n);
  });

  it("advances with old resting orders and cancels only the still-unresolved epoch", async () => {
    const bot = createBotContext({ ASSET_ID: "123" });
    Object.assign(bot.state, { epoch: 4n, asset: asset(4n), expiredEpoch: 4n });
    const intent = bot.orderIntents.getOrCreate({
      kind: "place",
      assetId: "123",
      epoch: 4n,
      slot: "old",
      side: "buy",
      price: 10,
      size: 1,
    });
    const next = bot.orderIntents.getOrCreate({
      kind: "cancel",
      assetId: "123",
      epoch: 5n,
      slot: "new",
      targetOrderHash: "new",
    });
    apiGetAsset.mockResolvedValue(asset(5n));
    apiGetAssetAtEpoch
      .mockResolvedValueOnce(asset(4n))
      .mockResolvedValue(asset(4n, { isResolved: true }));
    apiGetPending.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      seqId: 1n,
      buys: [{ id: "resting", epoch: 4n, side: "buy", price: 10, size: 1, time: 1 }],
      sells: [],
    });
    apiGetPosition.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      bookSeqId: 1n,
      size: 0n,
      side: false,
    });
    apiGetClaimable.mockResolvedValue({ claimable: 1n });
    const wallet = {} as never;
    const check = () => runWithBotContext(bot, () => runAssetEpochCheck(wallet));
    expect((await check()).changed).toBe(true);
    expect(bot.state.epoch).toBe(5n);
    expect(bot.orderIntents.getOutstanding()).toContain(intent);
    expect(apiCancelOrder.mock.calls).toEqual([[wallet, 4n, ZeroHash]]);
    expect(apiClaim).not.toHaveBeenCalled();
    await check();
    expect(apiCancelOrder).toHaveBeenCalledTimes(1);
    expect(bot.state.settlingEpochs.size).toBe(0);
    expect(bot.orderIntents.getOutstanding()).toEqual([next]);
    expect(apiClaim).toHaveBeenCalledWith(wallet, 4n);
  });

  it.each([false, true])(
    "accounts for late fills and resolution in the old epoch only (stream gap=%s)",
    async (gap) => {
      const bot = createBotContext({ ASSET_ID: "123" });
      const oldOrder: PendingOrder = {
        id: "old-order",
        epoch: 4n,
        side: "buy",
        price: 400_000,
        size: 10,
        account: "me",
        time: 1,
      };
      Object.assign(bot.state, {
        epoch: 4n,
        asset: asset(4n),
        invBase: 3,
        inventorySeq: { epoch: 4n, seqId: 10n },
      });
      const snapshot = {
        assetId: 123n,
        epoch: 4n,
        seqId: 10n,
        ts: 1n,
        buys: [oldOrder],
        sells: [],
      };
      const { reconcileOwnOrderSnapshot } = await import("../src/runtime/ownOrders.js");
      runWithBotContext(bot, () => reconcileOwnOrderSnapshot(snapshot));
      const oldIntent = bot.orderIntents.getOrCreate({
        kind: "place",
        assetId: "123",
        epoch: 4n,
        slot: "unknown",
        side: "buy",
        price: 500_000,
        size: 1,
      });
      const newIntent = bot.orderIntents.getOrCreate({
        kind: "place",
        assetId: "123",
        epoch: 5n,
        slot: "new",
        side: "buy",
        price: 500_000,
        size: 1,
      });

      const stream = {
        seqId: 10n as bigint | null,
        requiredSnapshotSeq: 0n,
        buffered: [],
        disconnected: false,
      };
      apiGetAsset.mockResolvedValue(asset(5n));
      apiGetAssetAtEpoch.mockResolvedValue(asset(4n));
      apiGetPending.mockResolvedValue(snapshot);
      await runWithBotContext(bot, () => runAssetEpochCheck({} as never, stream));
      const previous = bot.state.settlingEpochs.get(4n)!;
      bot.state.invBase = 55;
      bot.state.inventorySeq = { epoch: 5n, seqId: 1n };
      const localBook = createLocalOrderBookState(123n);
      installBookSnapshot(localBook, {
        assetId: 123n,
        epoch: 5n,
        seqId: 1n,
        ts: 1n,
        bids: [],
        asks: [],
      });
      const market = new RuntimeEventQueue();
      const trading = new RuntimeEventQueue();
      const controller = new AbortController();
      const marketTask = runWithBotContext(bot, () =>
        runMarketDataLoop(
          { localBook, bookReady: true, privateStream: stream },
          market,
          trading,
          controller.signal,
        ),
      );
      try {
        const trade = {
          type: "market",
          update: {
            type: "trade",
            assetId: 123n,
            epoch: 4n,
            seqId: gap ? 12n : 11n,
            data: { orderId: oldOrder.id, id: 42n, fill: 4n, fillPrice: 400_000n },
          },
        } as const;
        market.publish(trade as never);
        market.publish(trade as never);
        await vi.advanceTimersByTimeAsync(0);
        if (gap) {
          expect(previous.streamSeq).toBeNull();
          expect(previous.state.invBase).toBe(3);
          apiGetPending.mockResolvedValue({
            ...snapshot,
            seqId: 12n,
            buys: [{ ...oldOrder, size: 6 }],
          });
          apiGetPosition.mockResolvedValue({
            assetId: 123n,
            epoch: 4n,
            bookSeqId: 12n,
            size: 7n,
            side: false,
          });
          await runWithBotContext(bot, () => runAssetEpochCheck({} as never, stream));
        }
        expect(previous.state.invBase).toBe(7);
        expect(previous.state.pending.get(oldOrder.id)?.size).toBe(6);
        expect(bot.state.invBase).toBe(55);
        expect(bot.state.pending.size).toBe(0);
        expect(trading.drain()).toEqual(
          gap ? [] : [{ type: "own-order-changed", epoch: 4n, trade: true }],
        );

        market.publish({
          type: "market",
          update: { ...trade.update, type: "resolution", seqId: 13n },
        } as never);
        await vi.advanceTimersByTimeAsync(0);
        expect(previous.state.resolvedEpoch).toBe(4n);
        expect(previous.state.pending.size).toBe(0);
        expect(oldIntent.status).toBe("unfulfillable");
        expect(bot.orderIntents.getOutstanding()).toEqual([newIntent]);
        expect(localBook.closed).toBe(false);
        expect(bot.state.resolvedEpoch).not.toBe(5n);

        apiGetPosition.mockResolvedValue({
          assetId: 123n,
          epoch: 4n,
          bookSeqId: null,
          size: 8n,
          side: false,
        });
        apiGetClaimable.mockResolvedValue({ claimable: 0n });
        await runWithBotContext(bot, () => runAssetEpochCheck({} as never, stream));
        expect(previous.state.invBase).toBe(8);
        expect(bot.state.invBase).toBe(55);
        expect(bot.state.settlingEpochs.size).toBe(0);
        expect(apiGetAssetAtEpoch).toHaveBeenCalledTimes(gap ? 2 : 1);
      } finally {
        controller.abort();
        market.wake();
        await marketTask;
      }
    },
  );

  it("retires current-epoch intents on REST resolution and accepts a terminal position without a sequence", async () => {
    const bot = createBotContext({ ASSET_ID: "123" });
    Object.assign(bot.state, { epoch: 4n, asset: asset(4n) });
    const intent = bot.orderIntents.getOrCreate({
      kind: "cancel",
      assetId: "123",
      epoch: 4n,
      slot: "target",
      targetOrderHash: "target",
    });
    apiGetAsset.mockResolvedValue(asset(4n, { isResolved: true }));
    apiGetPending.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      seqId: 1n,
      buys: [{ id: "stale-order" }],
      sells: [],
    });
    apiGetPosition.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      size: 3n,
      side: false,
      bookSeqId: null,
    });
    apiGetBalance.mockResolvedValue({ balance: 123n, pending: 0n });
    await runWithBotContext(bot, async () => {
      await runAssetEpochCheck({} as never);
      await refreshPrivateState({} as never);
    });
    expect(bot.orderIntents.getOutstanding()).toEqual([]);
    expect(intent.status).toBe("completed");
    expect(bot.state.pending.size).toBe(0);
    expect(bot.state.invBase).toBe(3);
    expect(apiCancelOrder).not.toHaveBeenCalled();
  });

  it("marks a resolved current epoch as resolved even when its price is zero", async () => {
    apiGetAsset.mockResolvedValue(
      asset(4n, {
        resolutionPrice: 0n,
        isResolved: true,
      }),
    );

    const result = await runAssetEpochCheck({} as never);

    expect(result).toEqual({ changed: false, resolved: true });
    expect(STATE.asset?.isResolved).toBe(true);
  });
});

describe("graceful shutdown order cancellation", () => {
  it("returns without scanning epochs when pending balance is below dust", async () => {
    apiGetBalance.mockResolvedValue({ pending: 0n });

    await cancelAllOpenOrdersOnShutdown({} as never, 2n);

    expect(apiGetBalance).toHaveBeenCalledOnce();
    expect(apiGetPending).not.toHaveBeenCalled();
    expect(apiCancelOrder).not.toHaveBeenCalled();
  });

  it("rechecks pending orders after submitting cancel-all", async () => {
    apiGetBalance
      .mockResolvedValueOnce({ pending: 2_000_000n })
      .mockResolvedValueOnce({ pending: 0n });
    apiGetPending
      .mockResolvedValueOnce({ buys: [{ id: "order" }], sells: [] })
      .mockResolvedValue({ buys: [], sells: [] });

    const promise = cancelAllOpenOrdersOnShutdown({} as never, 0n);
    await vi.runAllTimersAsync();
    await promise;

    expect(apiCancelOrder).toHaveBeenCalledWith(expect.anything(), 0n, expect.any(String));
    expect(apiGetPending).toHaveBeenCalledTimes(2);
    expect(apiGetBalance).toHaveBeenCalledTimes(2);
  });
});

describe("stale reference price", () => {
  const emptyPending = { buys: [], sells: [] };
  const openPending = { buys: [{ id: "open-order" }], sells: [] };

  const wallet = {} as never;

  it("cancels resting quotes when quote maintenance pauses", async () => {
    apiGetPending.mockResolvedValue(openPending);

    await runQuoteMaintenance(wallet);

    expect(apiGetPending).toHaveBeenCalledWith(STATE.account, 4n);
    expect(apiCancelOrder).toHaveBeenCalledOnce();
    expect(apiCancelOrder).toHaveBeenCalledWith(expect.anything(), 4n, ZeroHash);
    expect(apiSendOrder).not.toHaveBeenCalled();
    expect(apiCancelReplaceOrder).not.toHaveBeenCalled();
  });

  it.each(["buys", "sells"] as const)(
    "keeps cancelling while pending %s remain, including after an epoch change",
    async (side) => {
      apiGetPending.mockResolvedValue({ ...emptyPending, [side]: [{ id: "open-order" }] });

      await cancelQuotesWhileStale(wallet);
      await vi.advanceTimersByTimeAsync(999);
      await cancelQuotesWhileStale(wallet);
      expect(apiGetPending).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      await cancelQuotesWhileStale(wallet);
      expect(apiGetPending).toHaveBeenCalledTimes(2);
      expect(apiCancelOrder).toHaveBeenCalledTimes(2);

      STATE.epoch = 5n;
      await cancelQuotesWhileStale(wallet);
      expect(apiGetPending).toHaveBeenLastCalledWith(STATE.account, 5n);
      expect(apiCancelOrder).toHaveBeenCalledTimes(3);
      expect(apiCancelOrder).toHaveBeenLastCalledWith(expect.anything(), 5n, ZeroHash);
    },
  );

  it("skips cancellation when empty but cancels orders appearing later in the same epoch", async () => {
    apiGetPending
      .mockResolvedValueOnce(openPending)
      .mockResolvedValueOnce(emptyPending)
      .mockResolvedValueOnce(openPending);

    await cancelQuotesWhileStale(wallet);
    expect(apiCancelOrder).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await cancelQuotesWhileStale(wallet);
    expect(apiCancelOrder).toHaveBeenCalledTimes(1);
    await cancelQuotesWhileStale(wallet);
    expect(apiGetPending).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1_000);
    await cancelQuotesWhileStale(wallet);
    expect(apiCancelOrder).toHaveBeenCalledTimes(2);
    expect(apiGetPending).toHaveBeenCalledTimes(3);
  });

  it("starts the retry interval after an in-flight cancellation finishes", async () => {
    apiGetPending.mockResolvedValue(openPending);
    let finish!: () => void;
    apiCancelOrder.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const first = cancelQuotesWhileStale(wallet);
    await vi.advanceTimersByTimeAsync(2_000);
    await cancelQuotesWhileStale(wallet);
    expect(apiGetPending).toHaveBeenCalledOnce();
    finish();
    await first;
    await cancelQuotesWhileStale(wallet);
    expect(apiGetPending).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(1_000);
    await cancelQuotesWhileStale(wallet);
    expect(apiCancelOrder).toHaveBeenCalledTimes(2);
  });

  it("retries a failed cancel after the deadline while orders remain", async () => {
    apiGetPending.mockResolvedValue(openPending);
    apiCancelOrder.mockRejectedValueOnce(new Error("network")).mockResolvedValue(undefined);

    await cancelQuotesWhileStale(wallet);
    await cancelQuotesWhileStale(wallet);
    expect(apiCancelOrder).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await cancelQuotesWhileStale(wallet);
    expect(apiGetPending).toHaveBeenCalledTimes(2);
    expect(apiCancelOrder).toHaveBeenCalledTimes(2);
  });

  it("throttles a failed pending lookup and checks again after the deadline", async () => {
    apiGetPending
      .mockRejectedValueOnce(new Error("lookup unavailable"))
      .mockResolvedValue(openPending);
    await cancelQuotesWhileStale(wallet);
    await cancelQuotesWhileStale(wallet);
    expect(apiGetPending).toHaveBeenCalledOnce();
    expect(apiCancelOrder).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    await cancelQuotesWhileStale(wallet);
    expect(apiGetPending).toHaveBeenCalledTimes(2);
    expect(apiCancelOrder).toHaveBeenCalledOnce();
  });
});

describe("cancel scan bounds", () => {
  const scannedEpochs = () => apiGetPending.mock.calls.map(([, epoch]) => epoch);

  it("stops the shutdown scan at the lookback when account pending never clears", async () => {
    STATE.epoch = 100n;
    apiGetBalance.mockResolvedValue({ pending: 50_000_000n });
    apiGetPending.mockResolvedValue({ buys: [], sells: [] });

    const promise = cancelAllOpenOrdersOnShutdown({} as never, 100n);
    await vi.runAllTimersAsync();
    await promise;

    expect(scannedEpochs()).toEqual([100n, 99n, 98n, 97n]);
  });

  it("stops cancelAllOrders at the lookback when account pending never clears", async () => {
    STATE.epoch = 100n;
    apiGetBalance.mockResolvedValue({ pending: 50_000_000n });
    apiGetPending.mockResolvedValue({ buys: [], sells: [] });

    const promise = cancelAllOrders({} as never);
    await vi.runAllTimersAsync();
    await promise;

    expect(scannedEpochs()).toEqual([100n, 99n, 98n, 97n]);
  });

  it("still reaches the bot's own epoch when starting from a newer one", async () => {
    STATE.epoch = 90n;
    apiGetBalance.mockResolvedValue({ pending: 50_000_000n });
    apiGetPending.mockResolvedValue({ buys: [], sells: [] });

    const promise = cancelAllOrders({} as never, 100n);
    await vi.runAllTimersAsync();
    await promise;

    expect(scannedEpochs()[0]).toBe(100n);
    expect(scannedEpochs().at(-1)).toBe(87n);
    expect(scannedEpochs()).toContain(90n);
  });
});

describe("resolved-epoch trading guards", () => {
  it("does not quote a resolved asset", async () => {
    STATE.asset = asset(4n, { isResolved: true, resolutionPrice: 600_000n });

    await runQuoteMaintenance({} as never);

    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("does not aggress on a resolved asset", async () => {
    STATE.asset = asset(4n, { isResolved: true, resolutionPrice: 600_000n });

    await runAggression({} as never);

    expect(apiSendOrder).not.toHaveBeenCalled();
  });
});

describe("expired-epoch order handling", () => {
  it("cancels resting quotes after expiration without waiting on quote maintenance", async () => {
    STATE.asset!.expiration = BigInt(Math.floor(Date.now() / 1_000));
    apiGetPending.mockResolvedValue({ buys: [{ id: "resting" }], sells: [] });
    apiCancelOrder.mockResolvedValue({ data: { status: "CANCELLED" } });

    await cancelQuotesForExpiredEpoch({} as never);

    expect(apiCancelOrder).toHaveBeenCalledWith(expect.anything(), 4n, ZeroHash);
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("skips cancel-all if the pending lookup crosses resolution or rollover", async () => {
    STATE.asset!.expiration = BigInt(Math.floor(Date.now() / 1000));
    apiGetPending.mockImplementationOnce(async () => {
      STATE.resolvedEpoch = 4n;
      return { buys: [{ id: "resting" }], sells: [] };
    });
    await cancelQuotesForExpiredEpoch({} as never);
    await cancelQuotesForExpiredEpoch({} as never);
    expect(apiGetPending).toHaveBeenCalledTimes(1);
    expect(apiCancelOrder).not.toHaveBeenCalled();
    STATE.resolvedEpoch = null;
    apiGetPending.mockImplementationOnce(async () => {
      STATE.epoch = 5n;
      return { buys: [{ id: "resting" }], sells: [] };
    });
    await cancelQuotesForExpiredEpoch({} as never);
    expect(apiCancelOrder).not.toHaveBeenCalled();
  });

  it("does not cancel active quotes through the expired-epoch path", async () => {
    await cancelQuotesForExpiredEpoch({} as never);

    expect(apiGetPending).not.toHaveBeenCalled();
    expect(apiCancelOrder).not.toHaveBeenCalled();
  });

  it("stops IOC attempts for an epoch rejected as expiring", async () => {
    const bot = createBotContext({ ASSET_ID: "123", IS_TAKER: true });
    Object.assign(bot.state, {
      asset: STATE.asset,
      epoch: 4n,
      book: STATE.book,
      aggressionBlockedEpoch: 4n,
    });

    await runWithBotContext(bot, () => runAggression({} as never));

    expect(apiSendOrder).not.toHaveBeenCalled();
    expect(bot.orderIntents.getOutstanding()).toEqual([]);
  });
});

describe("active quote batches", () => {
  let botContext: ReturnType<typeof createBotContext>;
  const wallet = { address: "0xwallet" } as never;
  const accepted = { request: { orderHash: "0xaccepted" }, data: { status: "ACCEPTED" } };
  const replaced = { request: { orderHash: "0xreplacement" }, data: { status: "SUCCESS" } };

  function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    return { promise, resolve, reject };
  }

  function setFairValue(protocolPrice: number) {
    botContext.state.oracle.stale = false;
    botContext.state.fairValue = {
      protocolPrice,
      probability: protocolPrice / 1_000_000,
      spot: 500_000n,
      strike: 500_000n,
      expiresInSec: 900,
      updatedAtMs: Date.now(),
    };
  }

  function addPendingBuy(id: string, price: number, size = 5_000_000) {
    const order: PendingOrder = {
      id,
      price,
      size,
      side: "buy",
      time: Date.now(),
      epoch: 4n,
      account: "0xwallet",
    };
    botContext.state.pending.set(id, order);
    botContext.state.pendingBuys.set(getOrderKey(order), order);
  }

  const liveStream = () => ({
    seqId: 1n,
    disconnected: false,
    requiredSnapshotSeq: 0n,
    buffered: [],
  });
  const runBatch = (stream = liveStream()) =>
    runWithBotContext(botContext, () => runQuoteMaintenance(wallet, stream));

  function flattenCoordinatorContext() {
    const localBook = createLocalOrderBookState(123n);
    installBookSnapshot(localBook, botContext.state.book!);
    return {
      wallet,
      localBook,
      queue: new RuntimeEventQueue(),
      privateStream: liveStream(),
      bookReady: true,
      assetReady: true,
      nextPrivateRefresh: Infinity,
      nextEpochCheck: Infinity,
      epochRefreshRequested: false,
      nextQuote: Infinity,
      nextAggression: Infinity,
      balanceRefreshPending: false,
    };
  }

  beforeEach(() => {
    vi.setSystemTime(1_700_000_000_000);
    botContext = createBotContext({
      ASSET_ID: "123",
      IS_TAKER: false,
      USE_ORACLE_FAIR_VALUE: true,
      REQUIRE_FRESH_FAIR_VALUE: true,
      FAIR_VALUE_WEIGHT: 1,
      LEVELS_PER_SIDE: 2,
      LADDER_PRICE_MODEL: 1,
      BASE_RESERVE_MIN: 0,
      MAX_CAPITAL_EXPOSURE_PERCENT: 100,
      MAX_CONTRACT_EXPOSURE_PCT: 5,
    });
    Object.assign(botContext.state, {
      asset: asset(4n, { strikePrice: 500_000n, expiration: 1_700_000_900n }),
      epoch: 4n,
      periodLength: 900,
      book: { assetId: 123n, epoch: 4n, seqId: 1n, ts: 1n, bids: [], asks: [] },
      account: "0xwallet",
      accountBalance: 1_000_000_000,
      baseBal: 1_000_000_000,
    });
    setFairValue(500_000);
    apiGetPending.mockImplementation(() =>
      Promise.resolve({
        epoch: 4n,
        buys: Array.from(botContext.state.pendingBuys.values()),
        sells: Array.from(botContext.state.pendingSells.values()),
      }),
    );
    apiSendOrder.mockResolvedValue(accepted);
    apiCancelReplaceOrder.mockResolvedValue(replaced);
  });

  it.each([
    { model: 1, bid: 480_500, age: 0, prices: [479_000, 522_000] },
    { model: 2, bid: 480_500, age: 0, prices: [479_000, 522_000] },
    { model: 2, bid: null, age: 0, prices: [522_000] },
    { model: 2, bid: 480_500, age: 100, prices: [] },
  ])(
    "applies the external bounds before sizing quotes for model $model with bid $bid and age $age",
    async ({ model, bid, age, prices }) => {
      Object.assign(botContext.config, {
        LADDER_PRICE_MODEL: model,
        LOGIT_HALF_SPREAD: 0.05,
        LEVEL_SPACING_NEAR: 2_000,
      });
      botContext.externalQuoteFilter = {
        feed: { start: vi.fn() },
        bufferTicks: 1,
        staleAfterMs: 100,
      };
      botContext.state.externalTopOfBook = {
        bestBid: bid,
        bestAsk: 520_500,
        verifiedAtMs: Date.now() - age,
      };

      await runBatch();

      expect(apiSendOrder.mock.calls.map(([, order]) => order.price).sort((a, b) => a - b)).toEqual(
        prices,
      );
    },
  );

  it("uses the env-configured Predict.fun quote and stops posting after an unmapped rollover", async () => {
    const { state, config } = botContext;
    Object.assign(config, {
      LADDER_PRICE_MODEL: 2,
      LOGIT_HALF_SPREAD: 0.05,
      LEVEL_SPACING_NEAR: 2_000,
    });
    const filter = createPredictQuoteFilterFromEnv(
      {
        PREDICT_QUOTE_FILTER_ENABLED: "true",
        PREDICT_API_KEY: "example-key",
        PREDICT_MARKET_MAP: JSON.stringify([
          { expiration: state.asset!.expiration.toString(), marketId: 789, outcome: "yes" },
        ]),
      },
      config.ASSET_ID,
      config.IS_TAKER,
    )!;
    botContext.externalQuoteFilter = filter;

    const marketUrl = "https://api.predict.fun/v1/markets/789";
    const fetchQuote = vi.spyOn(globalThis, "fetch").mockImplementation(async (url) => {
      if (url === marketUrl) {
        return Response.json({
          success: true,
          data: { id: 789, status: "REGISTERED", tradingStatus: "OPEN" },
        });
      }
      if (url === `${marketUrl}/quote`) {
        return Response.json({
          success: true,
          data: { marketId: 789, bestBid: [0.4805, 10], bestAsk: [0.5205, 10] },
        });
      }
      throw new Error(`Unexpected Predict.fun request: ${String(url)}`);
    });

    const coordinator = flattenCoordinatorContext();
    const subscription = new ExternalTopOfBookSubscription(filter, state, coordinator.queue);
    const context = { ...coordinator, nextQuote: 0, externalTopOfBook: subscription };
    const step = async () => {
      const task = runWithBotContext(botContext, () => runCoordinatorStep(context));
      await vi.advanceTimersByTimeAsync(0);
      await task;
    };

    try {
      await step();
      await vi.advanceTimersByTimeAsync(0);
      expect(state.externalTopOfBook).toEqual({
        bestBid: 480_500,
        bestAsk: 520_500,
        verifiedAtMs: Date.now(),
      });
      await step();
      expect(apiSendOrder.mock.calls.map(([, order]) => order.price).sort((a, b) => a - b)).toEqual(
        [479_000, 522_000],
      );

      // Install the market and book for the next epoch as the rollover would.
      state.asset = asset(5n, { expiration: 1_700_001_800n });
      state.epoch = 5n;
      state.book = { ...state.book!, epoch: 5n };
      installBookSnapshot(context.localBook, state.book);
      setFairValue(500_000);
      apiSendOrder.mockClear();
      context.nextQuote = 0;

      await step();
      expect(state.externalTopOfBook).toBeNull();
      expect(apiSendOrder).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(fetchQuote.mock.calls.map(([url]) => url)).toEqual([marketUrl, `${marketUrl}/quote`]);
    } finally {
      subscription.close();
    }
  });

  function enableExternalBounds() {
    Object.assign(botContext.config, {
      LADDER_PRICE_MODEL: 2,
      LEVELS_PER_SIDE: 1,
      LEVEL_SPACING_NEAR: 2_000,
      QUOTE_REPRICE_TICKS: 10,
      QUOTE_RESIZE_UNITS: 1_000,
    });
    botContext.externalQuoteFilter = {
      feed: { start: vi.fn() },
      bufferTicks: 1,
      staleAfterMs: 100,
    };
    botContext.state.externalTopOfBook = {
      bestBid: 498_000,
      bestAsk: 502_000,
      verifiedAtMs: Date.now(),
    };
  }

  it("replaces a resting bid one tick beyond the external cap despite the normal threshold", async () => {
    enableExternalBounds();
    addPendingBuy("violating", 498_000);

    await runBatch();

    expect(apiCancelReplaceOrder.mock.calls[0]?.[1]).toMatchObject({
      orderHash: "violating",
      price: 497_000,
    });
  });

  it("cancels a violating bid when the replacement price is cooling down", async () => {
    enableExternalBounds();
    addPendingBuy("violating", 498_000);
    botContext.quoteCooldowns.start(
      { assetId: "123", epoch: 4n, quoteSlot: "buy:497000" },
      "test cooldown",
    );
    apiCancelOrder.mockResolvedValue({ data: { status: "CANCELLED" } });

    await runBatch();

    expect(apiCancelReplaceOrder).not.toHaveBeenCalled();
    expect(apiCancelOrder.mock.calls[0]?.[2]).toBe("violating");
  });

  it.each([false, true])(
    "checks the latest external bounds before maker submission (replacement=%s)",
    async (replacement) => {
      enableExternalBounds();
      if (replacement) addPendingBuy("violating", 498_000);
      const sent = vi.fn();
      const submit = replacement ? apiCancelReplaceOrder : apiSendOrder;
      submit.mockImplementation(async (_wallet, _order, prepare) => {
        botContext.state.externalTopOfBook = null;
        prepare("not-sent");
        sent();
        return accepted;
      });

      expect(await runBatch()).toBe("reprice");
      expect(submit).toHaveBeenCalled();
      expect(sent).not.toHaveBeenCalled();
    },
  );

  it("cancels resting quotes when the external feed is unavailable and the maker loop is gated", async () => {
    enableExternalBounds();
    botContext.state.externalTopOfBook = null;
    addPendingBuy("violating", 498_000);
    apiCancelOrder.mockResolvedValue({ data: { status: "CANCELLED" } });
    const context = flattenCoordinatorContext();
    context.bookReady = false;
    context.queue.publish({ type: "external-top-of-book-changed" });

    await runWithBotContext(botContext, () => runCoordinatorStep(context));

    expect(apiCancelOrder.mock.calls[0]?.[2]).toBe("violating");
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("reschedules expiry widening and replaces a resting quote one tick farther out", async () => {
    Object.assign(botContext.config, {
      LADDER_PRICE_MODEL: 2,
      LEVELS_PER_SIDE: 1,
      LEVEL_SPACING_NEAR: 25_000,
      QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS: 60,
      QUOTE_LOOP_MS: 10_000,
      QUOTE_JITTER_MS: 0,
      QUOTE_REPRICE_TICKS: 10,
      QUOTE_RESIZE_UNITS: 1_000,
    });
    vi.setSystemTime(1_700_000_870_000);
    setFairValue(500_000);
    addPendingBuy("resting", 419_000);
    const localBook = createLocalOrderBookState(123n);
    installBookSnapshot(localBook, botContext.state.book!);
    const context = {
      wallet,
      localBook,
      queue: new RuntimeEventQueue(),
      privateStream: liveStream(),
      bookReady: true,
      assetReady: true,
      nextPrivateRefresh: Infinity,
      nextEpochCheck: Infinity,
      epochRefreshRequested: false,
      nextQuote: 0,
      nextAggression: Infinity,
      balanceRefreshPending: false,
    };

    const step = runWithBotContext(botContext, () => runCoordinatorStep(context));
    await vi.advanceTimersByTimeAsync(0);
    await step;

    expect(apiCancelReplaceOrder.mock.calls[0]?.[1]).toMatchObject({ price: 418_000 });
    expect(context.nextQuote).toBe(Date.now() + 1_000);
  });

  it.each([
    { override: 100, expectedPrices: [350_000, 400_000, 600_000, 650_000] },
    { override: null, expectedPrices: [378_000, 418_000, 582_000, 622_000] },
  ])(
    "uses model-2 spacing $override during the expiry window",
    async ({ override, expectedPrices }) => {
      Object.assign(botContext.config, {
        LADDER_PRICE_MODEL: 2,
        LEVEL_SPACING_NEAR: 25_000,
        LEVEL_SPACING_GROWTH: 1.5,
        QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS: 60,
      });
      botContext.state.ladderNearTicksOverride = override;
      vi.setSystemTime(1_700_000_870_000);
      setFairValue(500_000);

      await runBatch();

      const prices = apiSendOrder.mock.calls.map(([, order]) => order.price);
      expect(prices.sort((a, b) => a - b)).toEqual(expectedPrices);
    },
  );

  it.each([
    { override: 10, baseSpacing: 12_000 },
    { override: null, baseSpacing: 10_000 },
  ])(
    "reprices one tick inward after setting model-2 spacing to $override",
    async ({ override, baseSpacing }) => {
      Object.assign(botContext.config, {
        LADDER_PRICE_MODEL: 2,
        LEVELS_PER_SIDE: 1,
        LEVEL_SPACING_NEAR: baseSpacing,
        QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS: 0,
        QUOTE_REPRICE_TICKS: 10,
        QUOTE_RESIZE_UNITS: 1_000,
      });
      botContext.state.ladderNearTicksOverride = override;
      botContext.state.ladderSpacingRevision = 1;
      addPendingBuy("resting", 489_000);

      await runBatch();

      expect(apiCancelReplaceOrder.mock.calls[0]?.[1]).toMatchObject({ price: 490_000 });
      expect(botContext.state.reconciledLadderSpacingRevision).toBe(0);
    },
  );

  it("discards an old quote replacement when spacing changes before submission", async () => {
    botContext.config.LADDER_PRICE_MODEL = 2;
    botContext.state.ladderNearTicksOverride = 100;
    addPendingBuy("resting", 490_000);
    const submitReplacement = vi.fn();
    apiCancelReplaceOrder.mockImplementationOnce(async (_wallet, _order, prepare) => {
      botContext.state.ladderNearTicksOverride = 120;
      botContext.state.ladderSpacingRevision += 1;
      prepare("replacement-hash", "request-hash");
      submitReplacement();
      return replaced;
    });

    expect(await runBatch()).toBe("reprice");
    expect(apiCancelReplaceOrder).toHaveBeenCalledOnce();
    expect(submitReplacement).not.toHaveBeenCalled();
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it.each(["maker", "replacement", "IOC"])(
    "drops a prepared %s order when flattening starts before submission",
    async (kind) => {
      const state = botContext.state;
      if (kind === "replacement") addPendingBuy("old", 300_000);
      if (kind === "IOC") {
        Object.assign(botContext.config, {
          IS_TAKER: true,
          WIPE_LEVELS: 1,
          AGGRESSION_MODEL: "edge",
        });
        state.book!.asks = [{ price: 400_000, size: 2_000_000, orderCount: 1, orders: [] }];
      }
      const queue = new RuntimeEventQueue();
      const postOrder = vi.fn();
      const submit = kind === "replacement" ? apiCancelReplaceOrder : apiSendOrder;
      submit.mockImplementation(async (_wallet, _order, prepare) => {
        if (state.flatten === null) {
          startFlatten(state, queue, { side: "sell", limitPrice: 400_000, maxSize: 1_000_000 });
        }
        prepare("order-hash", "request-hash");
        postOrder();
        return accepted;
      });

      if (kind === "IOC") await runWithBotContext(botContext, () => runAggression(wallet));
      else expect(await runBatch()).toBe("paused");

      expect(submit).toHaveBeenCalled();
      expect(postOrder).not.toHaveBeenCalled();
      expect(botContext.orderIntents.getOutstanding()).toEqual([]);
      expect(queue.drain()).toEqual([{ type: "flatten-changed" }]);
    },
  );

  it("cancels resting orders and waits for a position snapshot covering their removal", async () => {
    const context = flattenCoordinatorContext();
    const state = botContext.state;
    addPendingBuy("resting", 400_000, 2_000_000);
    startFlatten(state, context.queue, { side: "sell", limitPrice: 400_000, maxSize: 1_000_000 });
    apiCancelOrder.mockResolvedValue({ data: { status: "CANCELLED" } });
    apiGetPending.mockResolvedValue({ assetId: 123n, epoch: 4n, seqId: 3n, buys: [], sells: [] });
    apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n, txId: 3n });
    const oldPosition = {
      assetId: 123n,
      epoch: 4n,
      bookSeqId: 2n,
      size: 5_000_000n,
      side: false,
      txId: 2n,
    };
    apiGetPosition
      .mockResolvedValueOnce(oldPosition)
      .mockResolvedValueOnce(oldPosition)
      .mockResolvedValue({ ...oldPosition, bookSeqId: 3n, size: 7_000_000n, txId: 3n });

    await runWithBotContext(botContext, () => runCoordinatorStep(context));
    expect(apiCancelOrder).toHaveBeenCalledExactlyOnceWith(
      wallet,
      4n,
      "resting",
      expect.any(BigInt),
      expect.any(Function),
    );
    expect(state.flatten?.phase).toBe("draining");

    const step = () => runWithBotContext(botContext, () => runCoordinatorStep(context));
    const stale = step();
    await vi.advanceTimersByTimeAsync(1_000);
    await stale;
    expect(state.flatten).toMatchObject({
      phase: "draining",
      reason: expect.stringContaining("position snapshot"),
    });
    expect(state.invBase).toBe(5_000_000);

    const fresh = step();
    await vi.advanceTimersByTimeAsync(1_000);
    await fresh;
    expect(state.invBase).toBe(7_000_000);
    expect(state.flatten?.phase).toBe("closing");
    expect(apiCancelOrder).toHaveBeenCalledOnce();
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("keeps draining while an earlier order submission is uncertain", async () => {
    const context = flattenCoordinatorContext();
    const state = botContext.state;
    const intent = botContext.orderIntents.getOrCreate({
      kind: "place",
      assetId: "123",
      epoch: 4n,
      slot: "old",
      side: "buy",
      size: 1_000_000,
      price: 400_000,
    });
    botContext.orderIntents.markUnknown(intent);
    startFlatten(state, context.queue, { side: "sell", limitPrice: 400_000, maxSize: 1_000_000 });
    apiGetPending.mockResolvedValue({ assetId: 123n, epoch: 4n, seqId: 3n, buys: [], sells: [] });
    apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n, txId: 3n });
    apiGetPosition.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      bookSeqId: 3n,
      size: 0n,
      side: false,
      txId: 3n,
    });

    await runWithBotContext(botContext, () => runCoordinatorStep(context));

    expect(state.flatten).toMatchObject({
      phase: "draining",
      reason: expect.stringContaining("outstanding order"),
    });
    expect(botContext.orderIntents.getOutstanding()).toEqual([intent]);
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it.each([
    { inventory: 3_500_000, side: "sell", maxSize: 5_000_000, expectedSize: 3_000_000 },
    { inventory: -7_000_000, side: "buy", maxSize: 2_000_000, expectedSize: 2_000_000 },
    { inventory: 8_000_000, side: "sell", maxSize: 9_000_000, expectedSize: 4_000_000 },
  ] as const)(
    "closes $inventory on the $side side within its price and size limits",
    async ({ inventory, side, maxSize, expectedSize }) => {
      const state = botContext.state;
      const price = 450_000;
      const levels = side === "sell" ? state.book!.bids : state.book!.asks;
      levels.push(
        { price, size: 4_000_000, orderCount: 1, orders: [] },
        {
          price: side === "sell" ? price - 1_000 : price + 1_000,
          size: 8_000_000,
          orderCount: 1,
          orders: [],
        },
      );
      state.bookUpdatedAtMs = Date.now();
      state.invBase = inventory;
      state.inventorySeq = { epoch: 4n, seqId: 1n };
      Object.assign(state.ownOrders, { epoch: 4n, seqId: 1n });
      startFlatten(state, new RuntimeEventQueue(), { side, limitPrice: price, maxSize });
      const flatten = state.flatten!;
      flatten.phase = "closing";
      apiSendOrder.mockImplementationOnce(async (_wallet, _order, prepare) => {
        prepare("close-order");
        return { request: { orderHash: "close-order" }, data: { status: "FILLED" } };
      });

      await runWithBotContext(botContext, () => runFlattenClose(wallet, flatten, liveStream()));

      expect(apiSendOrder).toHaveBeenCalledExactlyOnceWith(
        wallet,
        expect.objectContaining({
          epoch: 4n,
          side,
          price,
          size: expectedSize,
          tif: TimeInForce.IOC,
        }),
        expect.any(Function),
      );
      expect(flatten.phase).toBe("draining");
      expect(state.invBase).toBe(inventory);
    },
  );

  it.each(["partial fill", "transport failure"])(
    "reconciles a close with %s before retrying and stays paused once flat",
    async (firstResponse) => {
      const state = botContext.state;
      const context = flattenCoordinatorContext();
      const step = async (advanceMs = 0) => {
        const task = runWithBotContext(botContext, () => runCoordinatorStep(context));
        await vi.advanceTimersByTimeAsync(advanceMs);
        await task;
      };
      botContext.config.BOOK_STALE_MS = 60_000;
      state.bookUpdatedAtMs = Date.now();
      state.book!.bids.push({ price: 400_000, size: 10_000_000, orderCount: 1, orders: [] });
      startFlatten(state, context.queue, { side: "sell", limitPrice: 400_000, maxSize: 5_000_000 });
      const flatten = state.flatten!;
      const position = {
        assetId: 123n,
        epoch: 4n,
        bookSeqId: 3n,
        size: 5_000_000n,
        side: false,
        txId: 3n,
      };
      apiGetPosition.mockImplementation(async () => ({ ...position }));
      apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n, txId: 3n });
      apiGetPending.mockResolvedValue({ assetId: 123n, epoch: 4n, seqId: 3n, buys: [], sells: [] });
      apiSendOrder
        .mockImplementationOnce(async (_wallet, _order, prepare) => {
          prepare("first-close");
          if (firstResponse === "transport failure")
            throw new Error("connection closed after submission");
          return { request: { orderHash: "first-close" }, data: { status: "PARTIALLY_FILLED" } };
        })
        .mockImplementationOnce(async (_wallet, _order, prepare) => {
          prepare("second-close");
          return { request: { orderHash: "second-close" }, data: { status: "FILLED" } };
        });
      const receipt = {
        hash: "first-close",
        kind: "placement",
        processingStatus: "completed",
        outcome: "accepted",
      };
      apiGetOrderStatus
        .mockResolvedValueOnce({
          ...receipt,
          order: { hash: "first-close", status: "partially-filled", remainingSize: 3_000_000n },
        })
        .mockResolvedValue({
          ...receipt,
          order: { hash: "first-close", status: "cancelled", remainingSize: 0n },
        });

      await step();
      await step();
      expect(apiSendOrder.mock.calls.map(([, order]) => order.size)).toEqual([5_000_000]);
      expect(flatten.phase).toBe("draining");

      position.size = 3_000_000n;
      await step(1_000);
      expect(flatten.phase).toBe("draining");
      expect(apiSendOrder).toHaveBeenCalledOnce();

      await step(1_000);
      expect(flatten.phase).toBe("closing");
      await step();
      expect(apiSendOrder.mock.calls.map(([, order]) => order.size)).toEqual([
        5_000_000, 3_000_000,
      ]);
      expect(flatten.phase).toBe("draining");

      position.size = 0n;
      await step(1_000);
      await step();
      expect(flatten.phase).toBe("flat");
      context.queue.publish({ type: "oracle-state-changed" });
      await step();
      expect(apiSendOrder).toHaveBeenCalledTimes(2);
    },
  );

  it("drops a close order if the confirmed position shrinks before submission", async () => {
    const state = botContext.state;
    const stream = liveStream();
    state.book!.bids.push({ price: 400_000, size: 5_000_000, orderCount: 1, orders: [] });
    state.bookUpdatedAtMs = Date.now();
    state.invBase = 5_000_000;
    state.inventorySeq = { epoch: 4n, seqId: 1n };
    Object.assign(state.ownOrders, { epoch: 4n, seqId: 1n });
    startFlatten(state, new RuntimeEventQueue(), {
      side: "sell",
      limitPrice: 400_000,
      maxSize: 5_000_000,
    });
    const flatten = state.flatten!;
    flatten.phase = "closing";
    const postOrder = vi.fn();
    apiSendOrder.mockImplementationOnce(async (_wallet, _order, prepare) => {
      state.invBase = 2_000_000;
      prepare("stale-close");
      postOrder();
      return accepted;
    });

    await runWithBotContext(botContext, () => runFlattenClose(wallet, flatten, stream));

    expect(apiSendOrder).toHaveBeenCalledOnce();
    expect(postOrder).not.toHaveBeenCalled();
    expect(botContext.orderIntents.getOutstanding()).toEqual([]);
    expect(flatten.phase).toBe("draining");
  });

  describe("placements alongside pending cancellations", () => {
    function setup(balance = 1_000_000_000n, price = 300_000) {
      const state = botContext.state;
      state.ownOrders.epoch = 4n;
      state.inventorySeq = { epoch: 4n, seqId: 1n };
      addPendingBuy("cancelling", price, 50_000_000);
      Object.assign(state.balanceTracking, {
        verified: true,
        snapshotUsable: true,
        snapshot: { txId: 1n, balance },
      });
      const cancellation = botContext.orderIntents.getOrCreate({
        kind: "cancel",
        assetId: "123",
        epoch: 4n,
        slot: "cancelling",
        targetOrderHash: "cancelling",
      });
      botContext.orderIntents.markAccepted(cancellation);
      const sent: { side: string; size: number; price: number }[] = [];
      apiSendOrder.mockImplementation(async (_wallet, order, prepared) => {
        const hash = `${order.side}-${order.price}`;
        prepared(hash);
        sent.push(order);
        return { request: { orderHash: hash }, data: { status: "ACCEPTED" } };
      });
      return { state, cancellation, sent };
    }

    it("places independent asks while reserving the cancelling bid and its full size", async () => {
      const { state, cancellation, sent } = setup();
      await runBatch();
      expect(sent).toHaveLength(2);
      expect(sent.every((order) => order.side === "sell")).toBe(true);
      expect(state.pending.get("cancelling")?.size).toBe(50_000_000);
      expect(cancellation.status).toBe("accepted");
      const { orderReservations } = await import("../src/runtime/accountBalance.js");
      const reservations = orderReservations(state, botContext.orderIntents.getOutstanding());
      expect(reservations.confirmed).toBe(15_000_000n);
      expect(reservations.submitted).toBeGreaterThan(0n);
      expect(BigInt(state.baseBal)).toBe(
        1_000_000_000n - reservations.confirmed - reservations.submitted,
      );
      expect(apiCancelOrder).not.toHaveBeenCalled();
    });

    it("counts earlier submitted asks so concurrent candidates cannot exceed the side budget", async () => {
      const { sent } = setup();
      const { prepareOwnOrder } = await import("../src/runtime/ownOrders.js");
      runWithBotContext(botContext, () => {
        const submitted = botContext.orderIntents.getOrCreate({
          kind: "place",
          assetId: "123",
          epoch: 4n,
          slot: "existing-ask",
          side: "sell",
          price: 800_000,
          size: 10_000_000,
        });
        prepareOwnOrder(submitted, "existing-ask");
      });
      await runBatch();
      expect(sent).toHaveLength(1);
      expect(sent[0].side).toBe("sell");
    });

    it("does not spend cancelling collateral or reuse collateral between concurrent candidates", async () => {
      const { state, sent } = setup(30_000_000n, 400_000);
      botContext.config.MAX_CONTRACT_EXPOSURE_PCT = 100;
      await runBatch();
      expect(sent).toHaveLength(1);
      expect(sent[0].side).toBe("sell");
      expect(state.baseBal).toBeGreaterThanOrEqual(0);
      const { orderReservations } = await import("../src/runtime/accountBalance.js");
      const reservations = orderReservations(state, botContext.orderIntents.getOutstanding());
      expect(reservations.confirmed).toBe(20_000_000n);
      expect(reservations.confirmed + reservations.submitted).toBeLessThanOrEqual(30_000_000n);
    });

    it.each(["unverified", "unknown", "no-stream"])(
      "keeps the blanket block with %s state",
      async (condition) => {
        const { state, cancellation, sent } = setup();
        if (condition === "unverified") state.balanceTracking.verified = false;
        if (condition === "unknown") cancellation.status = "unknown";
        await runWithBotContext(botContext, () =>
          runQuoteMaintenance(wallet, condition === "no-stream" ? undefined : liveStream()),
        );
        expect(sent).toEqual([]);
        expect(apiSendOrder).not.toHaveBeenCalled();
      },
    );

    it.each(["duplicate", "unverified", "unknown"])(
      "checks again immediately before POST when state becomes %s",
      async (condition) => {
        const { state, sent } = setup();
        const submit = apiSendOrder.getMockImplementation()!;
        let changed = false;
        apiSendOrder.mockImplementation(async (wallet, order, prepared) => {
          if (!changed && order.side === "sell") {
            changed = true;
            if (condition === "duplicate")
              state.pending.set("racing-order", {
                id: "racing-order",
                epoch: 4n,
                side: order.side,
                price: order.price,
                size: order.size,
                time: Date.now(),
              });
            if (condition === "unverified") state.balanceTracking.verified = false;
            if (condition === "unknown") {
              const intent = botContext.orderIntents.getOrCreate({
                kind: "cancel",
                assetId: "123",
                epoch: 4n,
                slot: "unknown",
                targetOrderHash: "other",
              });
              botContext.orderIntents.markUnknown(intent, "unknown-request");
            }
          }
          return submit(wallet, order, prepared);
        });
        await runBatch();
        expect(sent).toHaveLength(condition === "duplicate" ? 1 : 0);
        expect(
          botContext.orderIntents
            .getOutstanding("place")
            .every((intent) => intent.expectedOrderHash != null),
        ).toBe(true);
      },
    );
  });

  it("verifies a stable reservation, skips a racing cancellation, and requires a clean check after a mismatch", async () => {
    const { applyOwnOrderUpdate } = await import("../src/runtime/ownOrders.js");
    await runWithBotContext(botContext, async () => {
      const state = botContext.state;
      addPendingBuy("old", 400_000);
      const snapshot = {
        assetId: 123n,
        epoch: 4n,
        seqId: 1n,
        buys: [...state.pending.values()],
        sells: [],
      };
      const balance = { balance: 10_000_000n, pending: 2_000_000n, txId: 8n };
      apiGetPending.mockResolvedValue(snapshot);
      apiGetBalance.mockResolvedValue(balance);
      apiGetPosition.mockResolvedValue({
        assetId: 123n,
        epoch: 4n,
        bookSeqId: 1n,
        txId: 8n,
        size: 0n,
        side: false,
      });
      const refresh = () => refreshPrivateState(wallet, liveStream());
      await refresh();
      expect(state.balanceTracking.verified).toBe(true);

      const delayed = deferred<typeof balance>();
      apiGetBalance.mockReturnValueOnce(delayed.promise);
      const duringCancel = refresh();
      applyOwnOrderUpdate({
        type: "cancel",
        assetId: 123n,
        epoch: 4n,
        seqId: 2n,
        data: { assetId: 123n, epoch: 4n, cancelId: "old", orderId: "cancel", arrivalTime: 2n },
      });
      delayed.resolve(balance);
      await duringCancel;
      expect(state.balanceTracking.verified).toBe(false);
      expect(state.pending.size).toBe(0);

      apiGetPending.mockResolvedValue({ ...snapshot, seqId: 2n, buys: [] });
      await refresh();
      expect(state.balanceTracking.verified).toBe(false);
      apiGetBalance.mockResolvedValue({ ...balance, pending: 0n });
      await refresh();
      expect(state.balanceTracking.verified).toBe(true);

      apiGetBalance.mockResolvedValue({ balance: 1n, pending: 0n, txId: 7n });
      await refresh();
      expect(state.balanceTracking.verified).toBe(false);
      expect(state.accountBalance).toBe(10_000_000);
      expect(state.baseBal).toBe(10_000_000);
    });
  });

  it("reserves collateral before sending concurrent quotes and discards unfunded intents", async () => {
    const tracking = botContext.state.balanceTracking;
    Object.assign(tracking, {
      verified: true,
      snapshotUsable: true,
      snapshot: { txId: 1n, balance: 1_000_000_000n },
    });
    let sent = 0;
    apiSendOrder.mockImplementation(async (_wallet, order, onPrepared) => {
      if (sent === 0) {
        // Only the first planned quote can still be funded when the batch starts sending.
        const price = order.side === "buy" ? order.price : 1_000_000 - order.price;
        tracking.snapshot = {
          txId: 2n,
          balance: (BigInt(order.size) * BigInt(price)) / 1_000_000n,
        };
      }
      onPrepared(String(order.nonce));
      sent++;
      return accepted;
    });
    await runBatch();
    expect(apiSendOrder.mock.calls.length).toBeGreaterThan(1);
    expect(sent).toBe(1);
    expect(botContext.state.baseBal).toBe(0);
    expect(botContext.orderIntents.getOutstanding().map((intent) => intent.status)).toEqual([
      "accepted",
    ]);
  });

  it.each(["place", "cancel-replace"] as const)(
    "settles every concurrent %s submission before requesting a reprice",
    async (kind) => {
      const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
      let elapsed = 0;
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const phase = kind === "place" ? "placements" : "replacements";
      if (kind === "cancel-replace") {
        addPendingBuy("old-buy-1", 300_000);
        addPendingBuy("old-buy-2", 200_000);
      }
      const count = kind === "place" ? 4 : 2;
      const responses = Array.from({ length: count }, () => deferred<typeof accepted>());
      const allStarted = deferred<void>();
      const submit = kind === "place" ? apiSendOrder : apiCancelReplaceOrder;
      let submitted = 0;
      submit.mockImplementation((_wallet, order, onPrepared) => {
        onPrepared(`order-${order.replacementNonce ?? order.nonce}`, `request-${order.nonce}`);
        const response = responses[submitted++];
        if (submitted === count) allStarted.resolve();
        return response.promise;
      });

      let finished = false;
      const batch = runBatch().then((result) => {
        finished = true;
        return result;
      });

      // Every request must start before any response is released.
      await allStarted.promise;
      expect(submit).toHaveBeenCalledTimes(count);
      const intents = botContext.orderIntents.getOutstanding(kind);
      expect(intents).toHaveLength(count);
      expect(intents.every((intent) => intent.status === "attempted")).toBe(true);
      for (const intent of intents) {
        expect(intent.expectedOrderHash).toBe(`order-${intent.replacementNonce ?? intent.nonce}`);
        expect(intent.requestHash).toBe(
          kind === "place" ? intent.expectedOrderHash : `request-${intent.nonce}`,
        );
      }
      expect(new Set(intents.map((intent) => intent.nonce)).size).toBe(count);
      setFairValue(600_000);

      expect(botContext.state.makerQuoteReference).toEqual({ epoch: 4n, price: 500_000 });

      // Complete the last request first.
      responses[count - 1].resolve(kind === "place" ? accepted : replaced);
      await vi.advanceTimersByTimeAsync(0);
      expect(intents[count - 1].status).toBe("accepted");
      expect(intents[count - 1].requestHash).toBe(
        kind === "place" ? "0xaccepted" : "0xreplacement",
      );
      expect(intents[0].status).toBe("attempted");
      expect(finished).toBe(false);
      expect(debug).not.toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation: "quote-submission-group",
          phase,
        }),
      );

      elapsed = 250;
      for (const response of responses.slice(0, -1)) {
        response.resolve(kind === "place" ? accepted : replaced);
      }
      expect(await batch).toBe("reprice");
      expect(kind === "place" ? apiCancelReplaceOrder : apiSendOrder).not.toHaveBeenCalled();
      expect(intents.every((intent) => intent.status === "accepted")).toBe(true);
      expect(botContext.orderIntents.getOutstanding()).toEqual(intents);
      expect(debug).toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation: "quote-submission-group",
          phase,
          assetId: "123",
          epoch: "4",
          candidates: count,
          rejectedTasks: 0,
          durationMs: 250,
          outcome: "returned",
        }),
      );
    },
  );

  it.each(["maker", "replacement", "IOC"])(
    "applies a %s fill while its POST is in flight",
    async (kind) => {
      const state = botContext.state;
      if (kind === "replacement") addPendingBuy("old", 300_000);
      if (kind === "IOC") {
        Object.assign(botContext.config, {
          IS_TAKER: true,
          WIPE_LEVELS: 1,
          AGGRESSION_MODEL: "edge",
        });
        state.book!.asks = [{ price: 400_000, size: 2_000_000, orderCount: 1, orders: [] }];
        apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n });
      }
      state.inventorySeq = { epoch: 4n, seqId: 1n };
      const localBook = createLocalOrderBookState(123n);
      installBookSnapshot(localBook, state.book!);
      const market = new RuntimeEventQueue();
      const trading = new RuntimeEventQueue();
      const controller = new AbortController();
      const marketTask = runWithBotContext(botContext, () =>
        runMarketDataLoop(
          {
            localBook,
            bookReady: true,
            privateStream: {
              seqId: 1n,
              buffered: [],
              requiredSnapshotSeq: 0n,
              disconnected: false,
            },
          },
          market,
          trading,
          controller.signal,
        ),
      );
      const post = deferred<typeof accepted>();
      const submit = kind === "replacement" ? apiCancelReplaceOrder : apiSendOrder;
      submit.mockImplementationOnce((_wallet, _input, onPrepared) => {
        onPrepared("mine");
        return post.promise;
      });
      const batch =
        kind === "IOC" ? runWithBotContext(botContext, () => runAggression(wallet)) : runBatch();
      try {
        await vi.advanceTimersByTimeAsync(0);
        const tracked = state.ownOrders.orders.get("mine")!;
        const intent = botContext.orderIntents
          .getOutstanding()
          .find((i) => i.expectedOrderHash === "mine")!;
        expect(tracked.status).toBe("submitted");
        const data = {
          orderId: "mine",
          assetId: 123n,
          epoch: 4n,
          price: BigInt(tracked.order.price),
          size: BigInt(tracked.order.size),
          side: tracked.order.side,
          arrivalTime: 1n,
          tif: kind === "IOC" ? "IOC" : "ALO",
          type: "LIMIT",
        };
        const original = tracked.order.size;
        market.publish({
          type: "market",
          update: { type: "order", assetId: 123n, epoch: 4n, seqId: 2n, data },
        });
        for (const [seqId, fill] of [
          [3n, 250_000n],
          [4n, data.size - 250_000n],
        ]) {
          const update = {
            type: "trade" as const,
            assetId: 123n,
            epoch: 4n,
            seqId,
            data: { ...data, id: seqId, fillPrice: data.price, fill },
          };
          market.publish({ type: "market", update });
          market.publish({ type: "market", update });
          await vi.advanceTimersByTimeAsync(0);
          if (seqId === 3n) expect(state.pending.get("mine")?.size).toBe(original - 250_000);
        }
        expect(intent.status).toBe("completed");
        expect(state.pending.has("mine")).toBe(false);
        expect(tracked.status).toBe("filled");
        expect(tracked.submissionPending).toBe(true);
        expect(state.invBase).toBe(tracked.order.side === "buy" ? original : -original);
        expect(trading.drain()).toContainEqual({
          type: "own-order-changed",
          trade: true,
          epoch: 4n,
        });
        post.reject(new Error("late timeout"));
        await batch;
        expect(tracked.submissionPending).toBe(false);
        expect(intent.status).toBe("completed");
        expect(state.inventorySeq?.seqId).toBe(4n);
      } finally {
        post.resolve(accepted);
        controller.abort();
        market.wake();
        await Promise.all([marketTask, batch]);
      }
    },
  );

  it("does not complete a submission from an empty snapshot requested before its HTTP acknowledgement", async () => {
    const state = botContext.state;
    const post = deferred<typeof accepted>();
    apiSendOrder.mockImplementationOnce((_wallet, _input, onPrepared) => {
      onPrepared("in-flight");
      return post.promise;
    });
    const batch = runBatch();
    await vi.advanceTimersByTimeAsync(0);
    const intent = botContext.orderIntents
      .getOutstanding()
      .find((i) => i.expectedOrderHash === "in-flight")!;
    const pending = deferred<{
      assetId: bigint;
      epoch: bigint;
      seqId: bigint;
      buys: PendingOrder[];
      sells: PendingOrder[];
    }>();
    apiGetPending.mockReturnValueOnce(pending.promise);
    apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n });
    apiGetPosition.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      bookSeqId: 1n,
      size: 0n,
      side: false,
    });
    const refresh = runWithBotContext(botContext, () => refreshPrivateState(wallet));
    post.resolve(accepted);
    await batch;
    pending.resolve({ assetId: 123n, epoch: 4n, seqId: 1n, buys: [], sells: [] });
    expect(await refresh).toBe(1n);
    expect(intent.status).toBe("accepted");
    expect(state.ownOrders.orders.get("in-flight")?.status).toBe("submitted");

    const resting = { ...state.ownOrders.orders.get("in-flight")!.order, time: 7 };
    apiGetPending.mockResolvedValueOnce({
      assetId: 123n,
      epoch: 4n,
      seqId: 2n,
      buys: [resting],
      sells: [],
    });
    await runWithBotContext(botContext, () => refreshPrivateState(wallet));
    expect(state.pending.get(resting.id)).toMatchObject({ size: resting.size, time: 7 });
    expect(intent.status).toBe("completed");
  });

  it("cools down rejected replacements and allows their originals to be cancelled on a changed ladder", async () => {
    const { reconcileOwnOrderSnapshot, processOwnMarketUpdate } =
      await import("../src/runtime/ownOrders.js");
    addPendingBuy("old-1", 300_000);
    addPendingBuy("old-2", 200_000);
    runWithBotContext(botContext, () =>
      reconcileOwnOrderSnapshot({
        assetId: 123n,
        epoch: 4n,
        seqId: 1n,
        ts: 1n,
        buys: [...botContext.state.pending.values()],
        sells: [],
      }),
    );
    apiCancelReplaceOrder.mockImplementation(async (_wallet, input, onPrepared) => {
      onPrepared("replacement-" + input.orderHash);
      throw new HttpResponseError(400, "Bad Request", { error: "INVALID_SIZE" });
    });

    await runBatch();
    expect(apiCancelReplaceOrder).toHaveBeenCalledTimes(2);
    expect(botContext.orderIntents.getOutstanding("cancel-replace")).toEqual([]);
    expect(botContext.state.ownOrders.orders.has("replacement-old-2")).toBe(false);
    expect(botContext.state.pending.has("old-2")).toBe(true);
    await runBatch();
    expect(apiCancelReplaceOrder).toHaveBeenCalledTimes(2);

    botContext.config.LEVELS_PER_SIDE = 1;
    apiCancelOrder.mockImplementation(async (_wallet, epoch, hash) => {
      runWithBotContext(botContext, () =>
        processOwnMarketUpdate({
          type: "cancel",
          assetId: 123n,
          epoch,
          seqId: 2n,
          data: { assetId: 123n, epoch, orderId: "cancel", cancelId: hash, arrivalTime: 1n },
        }),
      );
      return { data: { status: "CANCELLED" } };
    });
    await runBatch();
    expect(apiCancelOrder).toHaveBeenCalledWith(
      wallet,
      4n,
      "old-2",
      expect.any(BigInt),
      expect.any(Function),
    );
    expect(botContext.state.pending.has("old-2")).toBe(false);
    expect(botContext.orderIntents.getOutstanding("cancel")).toEqual([]);
  });

  it("stops remaining batch phases after an explicit replacement expiry rejection", async () => {
    addPendingBuy("old-buy", 300_000);
    apiCancelReplaceOrder.mockRejectedValueOnce(
      new HttpResponseError(400, "Bad Request", { error: "MARKET_EXPIRED" }),
    );

    expect(await runBatch()).toBe("paused");

    expect(botContext.state.expiredEpoch).toBe(4n);
    expect(botContext.state.pending.has("old-buy")).toBe(true);
    expect(botContext.orderIntents.getOutstanding("cancel-replace")).toEqual([]);
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("continues the batch when target movement stays within one tick", async () => {
    const response = deferred<typeof accepted>();
    const started = deferred<void>();
    apiSendOrder.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });

    const batch = runBatch();
    await started.promise;
    setFairValue(501_000);
    response.resolve(accepted);

    expect(await batch).toBeUndefined();
    expect(apiSendOrder).toHaveBeenCalledTimes(4);
  });

  it("stops the current and subsequent maker passes after a sharp move during replacement", async () => {
    const protection = new SharpMoveProtection(wallet);
    botContext.config.QUOTE_SHARP_MOVE_TICKS = 30;
    addPendingBuy("old-buy", 300_000);
    const response = deferred<typeof replaced>();
    const started = deferred<void>();
    apiCancelReplaceOrder.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    apiCancelOrder.mockResolvedValueOnce({ data: { status: "CANCELLED" } });

    const batch = runBatch();
    await started.promise;
    setFairValue(530_000);
    runWithBotContext(botContext, () => protection.onFairValue(530_000));
    expect(apiCancelOrder).toHaveBeenCalledWith(wallet, 4n, ZeroHash, expect.any(BigInt));
    response.resolve(replaced);
    expect(await batch).toBe("paused");
    expect(await runBatch()).toBe("paused");
    expect(apiCancelReplaceOrder).toHaveBeenCalledOnce();
    expect(apiSendOrder).not.toHaveBeenCalled();
    await protection.stop();
  });

  it("ignores a late cancel-all failure after the epoch rolls over", async () => {
    await runWithBotContext(botContext, async () => {
      const protection = new SharpMoveProtection(wallet);
      const oldSweep = deferred<typeof replaced>();
      apiCancelOrder.mockReturnValueOnce(oldSweep.promise).mockResolvedValue({
        data: { status: "CANCELLED" },
      });
      botContext.config.QUOTE_SHARP_MOVE_TICKS = 30;
      const state = botContext.state;
      const assetId = encodeAssetId(123, 2, 0, 900, "500000", 0);
      botContext.config.ASSET_ID = assetId.toString();
      state.asset = asset(4n, { assetId });
      state.makerQuoteReference = { epoch: 4n, price: 500_000 };
      try {
        protection.onFairValue(530_000);
        expect(state.sharpMovePause?.sweepInFlight).toBe(true);
        apiGetAsset.mockResolvedValue(asset(5n, { assetId }));
        apiGetAssetAtEpoch.mockResolvedValue(asset(4n, { assetId, isResolved: true }));
        apiGetPosition.mockResolvedValue({ assetId, epoch: 4n, size: 0n, side: false });
        apiGetClaimable.mockResolvedValue({ claimable: 0n });
        await runAssetEpochCheck(wallet);
        expect(state.epoch).toBe(5n);
        expect(state.sharpMovePause).toBeNull();
        expect(state.makerQuoteReference).toBeNull();

        state.makerQuoteReference = { epoch: 5n, price: 600_000 };
        protection.onFairValue(570_000);
        const newPause = state.sharpMovePause;
        oldSweep.reject(new Error("late failure for epoch 4"));
        await vi.advanceTimersByTimeAsync(0);
        expect(state.sharpMovePause).toBe(newPause);
        expect(newPause).toMatchObject({
          epoch: 5n,
          needsSweep: false,
          sweepInFlight: false,
          sweepCount: 1,
        });
        expect(apiCancelOrder.mock.calls.map(([, epoch]) => epoch)).toEqual([4n, 5n]);
      } finally {
        oldSweep.resolve(replaced);
        await protection.stop();
      }
    });
  });

  it("pulls quotes during a stalled replacement and requotes only after its late order is cleared", async () => {
    await runWithBotContext(botContext, async () => {
      const { state, config } = botContext;
      Object.assign(config, {
        FAIR_VALUE_VOL: 1,
        FAIR_VALUE_PAYS_ABOVE_STRIKE: true,
        FAIR_VALUE_STALE_MS: 60_000,
        QUOTE_SHARP_MOVE_TICKS: 30,
        QUOTE_REPRICE_TICKS: 10,
        QUOTE_RESUME_QUIET_MS: 1_000,
        ORACLE_NOTIFY_MIN_CHANGE_TICKS: 100,
        ORACLE_NOTIFY_INTERVAL_MS: 10_000,
      });
      state.oracle.symbolId = "1";
      const market = new RuntimeEventQueue();
      const protection = new SharpMoveProtection(wallet);
      const feed = await startOracleFeed(market, (price) => protection.onFairValue(price));
      const { onPrice } = subscribePrice.mock.lastCall![1];
      const publishSpot = (price: bigint) =>
        onPrice({ price, symbolId: 1n, ts: BigInt(Date.now()) });
      publishSpot(500_000n);
      const localBook = createLocalOrderBookState(123n);
      installBookSnapshot(localBook, state.book!);
      const controller = new AbortController();
      const ctx = {
        wallet,
        localBook,
        privateStream: liveStream(),
        queue: new RuntimeEventQueue(),
        requestSweep: () => protection.requestSweep(),
        bookReady: true,
        assetReady: true,
        nextPrivateRefresh: Infinity,
        nextEpochCheck: Infinity,
        epochRefreshRequested: false,
        nextQuote: 0,
        nextAggression: Infinity,
        balanceRefreshPending: false,
      };
      const marketTask = runMarketDataLoop(ctx, market, ctx.queue, controller.signal);
      addPendingBuy("old", 300_000);
      const post = deferred<typeof replaced>();
      const started = deferred<void>();
      apiCancelReplaceOrder.mockImplementationOnce((_wallet, _order, prepared) => {
        prepared("late");
        started.resolve();
        return post.promise;
      });
      const firstSweep = deferred<{ data: { status: string } }>();
      const cancelled = { data: { status: "CANCELLED" } };
      apiCancelOrder.mockReturnValueOnce(firstSweep.promise).mockResolvedValue(cancelled);
      const batch = runBatch(ctx.privateStream);
      try {
        await started.promise;
        publishSpot(500_200n);
        expect(state.fairValue!.protocolPrice - state.makerQuoteReference!.price).toBe(30_000);
        expect(apiCancelOrder).toHaveBeenCalledWith(wallet, 4n, ZeroHash, expect.any(BigInt));
        const pause = state.sharpMovePause!;
        const initialDeadline = pause.quietUntil;
        await vi.advanceTimersByTimeAsync(100);
        publishSpot(500_400n);
        expect(pause.quietUntil).toBe(initialDeadline + 100);
        expect(apiCancelOrder).toHaveBeenCalledTimes(1);
        firstSweep.resolve(cancelled);
        post.reject(new Error("response timed out"));
        expect(await batch).toBe("paused");
        expect(apiSendOrder).not.toHaveBeenCalled();

        let snapshotSeq = 1n;
        apiGetPending.mockImplementation(async () => ({
          assetId: 123n,
          epoch: 4n,
          seqId: snapshotSeq,
          buys: [],
          sells: [],
        }));
        apiGetPosition.mockImplementation(async () => ({
          assetId: 123n,
          epoch: 4n,
          bookSeqId: snapshotSeq,
          size: 0n,
          side: false,
        }));
        apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n });
        await vi.advanceTimersByTimeAsync(1_000);
        ctx.queue.publish({ type: "oracle-state-changed" });
        await runCoordinatorStep(ctx);
        expect(apiGetPending).toHaveBeenCalled();
        expect(state.pending.size).toBe(0);
        expect(state.sharpMovePause).toBe(pause);
        expect(apiSendOrder).not.toHaveBeenCalled();

        const { order } = state.ownOrders.orders.get("late")!;
        const data = {
          orderId: order.id,
          assetId: 123n,
          epoch: 4n,
          price: BigInt(order.price),
          size: BigInt(order.size),
          side: order.side,
          arrivalTime: 1n,
          tif: "ALO",
          type: "LIMIT",
        };
        market.publish({
          type: "market",
          update: { type: "order", assetId: 123n, epoch: 4n, seqId: 2n, data },
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(state.pending.has("late")).toBe(true);
        expect(apiCancelOrder).toHaveBeenCalledTimes(2);
        expect(apiSendOrder).not.toHaveBeenCalled();

        market.publish({
          type: "market",
          update: {
            type: "cancel",
            assetId: 123n,
            epoch: 4n,
            seqId: 3n,
            data: { ...data, cancelId: "late" },
          },
        });
        await vi.advanceTimersByTimeAsync(0);
        snapshotSeq = 3n;
        expect(state.pending.size).toBe(0);
        expect(state.sharpMovePause).toBe(pause);
        await vi.advanceTimersByTimeAsync(5_000);
        await runCoordinatorStep(ctx);
        expect(state.sharpMovePause).toBeNull();
        expect(state.makerQuoteReference?.price).toBe(state.fairValue!.protocolPrice);
        expect(apiSendOrder).toHaveBeenCalled();
      } finally {
        firstSweep.resolve(cancelled);
        post.resolve(replaced);
        controller.abort();
        market.wake();
        await Promise.all([marketTask, batch, feed.close(), protection.stop()]);
      }
    });
  });

  it("stops before placements when a newer epoch is observed during replacement", async () => {
    addPendingBuy("old-buy", 300_000);
    const response = deferred<typeof replaced>();
    const started = deferred<void>();
    apiCancelReplaceOrder.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    const stream = { ...liveStream(), newestObservedEpoch: 4n };
    const batch = runBatch(stream);
    await started.promise;
    stream.newestObservedEpoch = 5n;
    response.resolve(replaced);
    expect(await batch).toBe("paused");
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("pauses before placements when pricing becomes unavailable during replacements", async () => {
    addPendingBuy("old-buy-1", 300_000);
    addPendingBuy("old-buy-2", 200_000);
    const response = deferred<typeof replaced>();
    const started = deferred<void>();
    apiCancelReplaceOrder.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });

    const batch = runBatch();
    await started.promise;
    const intent = botContext.orderIntents.getOutstanding("cancel-replace")[0];
    runWithBotContext(botContext, markFairValueStale);
    response.resolve(replaced);

    expect(await batch).toBe("paused");
    expect(apiCancelReplaceOrder).toHaveBeenCalledTimes(2);
    expect(apiSendOrder).not.toHaveBeenCalled();
    expect(intent.status).toBe("completed");
  });

  it("rechecks pricing after reconciling an earlier epoch", async () => {
    addPendingBuy("old-buy", 300_000);
    botContext.orderIntents.getOrCreate({
      kind: "cancel-replace",
      assetId: "123",
      epoch: 3n,
      slot: "buy:450000",
      targetOrderHash: "old-buy",
      side: "buy",
      price: 450_000,
      size: 5_000_000,
    });
    const pending = deferred<{ epoch: bigint; buys: PendingOrder[]; sells: PendingOrder[] }>();
    const started = deferred<void>();
    apiGetPending.mockImplementationOnce(() => {
      started.resolve();
      return pending.promise;
    });

    const batch = runBatch();
    await started.promise;
    runWithBotContext(botContext, markFairValueStale);
    pending.resolve({
      epoch: 3n,
      buys: [],
      sells: [],
    });

    expect(await batch).toBe("paused");
    expect(apiSendOrder).not.toHaveBeenCalled();
    expect(apiCancelReplaceOrder).not.toHaveBeenCalled();
  });

  it.each(["CANCELLED", "CANCEL_NOT_COMMITTED"])(
    "blocks dependent placements while a %s target is still live",
    async (status) => {
      Object.assign(botContext.config, { LEVELS_PER_SIDE: 1 });
      addPendingBuy("keep-buy", 500_000, 50_000_000);
      addPendingBuy("cancel-buy", 300_000);
      apiCancelOrder.mockResolvedValue({ data: { status } });
      await runBatch();
      expect(apiCancelOrder).toHaveBeenCalledOnce();
      expect(apiGetPending).not.toHaveBeenCalled();
      expect(apiSendOrder).not.toHaveBeenCalled();

      const order = botContext.state.pending.get("cancel-buy")!;
      botContext.state.pending.delete(order.id);
      botContext.state.pendingBuys.delete(getOrderKey(order));
      await runBatch();
      expect(apiSendOrder).toHaveBeenCalledOnce();
      expect(apiGetPending).not.toHaveBeenCalled();
    },
  );

  it("holds a replacement's slot after its target disappears until the replacement is confirmed", async () => {
    const intent = botContext.orderIntents.getOrCreate({
      kind: "cancel-replace",
      assetId: "123",
      epoch: 4n,
      slot: "buy:500000",
      side: "buy",
      price: 500_000,
      size: 5_000_000,
      targetOrderHash: "gone",
    });
    intent.expectedOrderHash = "unconfirmed";
    botContext.orderIntents.markAccepted(intent);
    await runBatch();
    expect(apiGetPending).not.toHaveBeenCalled();
    expect(apiSendOrder).toHaveBeenCalledTimes(3);
    expect(
      apiSendOrder.mock.calls.some(([, order]) => order.side === "buy" && order.price === 500_000),
    ).toBe(false);
    expect(botContext.orderIntents.getOutstanding()).toContain(intent);
  });

  it("pauses dependent placements when the stream disconnects during a POST", async () => {
    const stream = liveStream();
    addPendingBuy("old-buy", 300_000);
    apiCancelReplaceOrder.mockImplementationOnce(async () => {
      stream.disconnected = true;
      return replaced;
    });
    expect(await runBatch(stream)).toBe("paused");
    expect(apiSendOrder).not.toHaveBeenCalled();
    expect(apiGetPending).not.toHaveBeenCalled();
  });

  it("records an unhandled group task failure after the remaining submission settles", async () => {
    const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
    for (const hash of ["first", "second"]) {
      botContext.orderIntents.getOrCreate({
        kind: "cancel",
        assetId: "123",
        epoch: 4n,
        slot: hash,
        targetOrderHash: hash,
      });
    }
    apiGetPending.mockResolvedValue({
      epoch: 4n,
      buys: [{ id: "first" }, { id: "second" }],
      sells: [],
    });
    const error = new Error("intent tracking failed");
    vi.spyOn(botContext.orderIntents, "markAttempted").mockImplementationOnce(() => {
      throw error;
    });
    const response = deferred<{ data: { status: string } }>();
    const started = deferred<void>();
    apiCancelOrder.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });
    let finished = false;
    const task = runWithBotContext(botContext, () => reconcileOrderIntents(wallet)).catch(
      (caught) => {
        finished = true;
        return caught;
      },
    );
    await started.promise;
    expect(finished).toBe(false);
    response.resolve({ data: { status: "CANCELLED" } });
    expect(await task).toBe(error);
    expect(debug).toHaveBeenCalledWith(
      "operation finished",
      expect.objectContaining({
        operation: "quote-submission-group",
        phase: "cancellations",
        candidates: 2,
        rejectedTasks: 1,
        durationMs: expect.any(Number),
        outcome: "returned",
      }),
    );
  });

  it.each([false, true])(
    "settles concurrent cancellations before verification (failure=%s)",
    async (failure) => {
      const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
      let elapsed = 0;
      vi.spyOn(performance, "now").mockImplementation(() => elapsed);
      const hashes = ["0xcancel-first", "0xcancel-second"];
      const intents = hashes.map((hash) =>
        botContext.orderIntents.getOrCreate({
          kind: "cancel",
          assetId: "123",
          epoch: 4n,
          slot: hash,
          targetOrderHash: hash,
        }),
      );
      const firstNonce = intents[0].nonce;
      const first = deferred<{ request: { orderHash: string } }>();
      const second = deferred<{ data: { status: string } }>();
      const bothStarted = deferred<void>();

      apiGetPending
        .mockResolvedValueOnce({
          epoch: 4n,
          buys: hashes.map((id) => ({ id })),
          sells: [],
        })
        .mockResolvedValueOnce({
          epoch: 4n,
          buys: failure ? [{ id: hashes[0] }] : [],
          sells: [],
        });

      apiCancelOrder
        .mockImplementationOnce((_wallet, _epoch, _hash, nonce, onPrepared) => {
          onPrepared(`cancel-${nonce}`);
          return first.promise;
        })
        .mockImplementationOnce((_wallet, _epoch, _hash, nonce, onPrepared) => {
          onPrepared(`cancel-${nonce}`);
          bothStarted.resolve();
          return second.promise;
        });

      const reconciliation = runWithBotContext(botContext, () => reconcileOrderIntents(wallet));

      // Both requests start while the first response is still pending.
      await bothStarted.promise;
      expect(apiCancelOrder.mock.calls).toEqual(
        intents.map((intent, i) => [wallet, 4n, hashes[i], intent.nonce, expect.any(Function)]),
      );

      expect(intents.map((intent) => intent.requestHash)).toEqual(
        intents.map((intent) => `cancel-${intent.nonce}`),
      );

      second.resolve({ data: { status: "CANCELLED" } });
      await vi.advanceTimersByTimeAsync(0);

      expect(intents[1].status).toBe("accepted");
      expect(intents[0].status).toBe("attempted");
      expect(apiGetPending).toHaveBeenCalledTimes(1);
      expect(debug).not.toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation: "quote-submission-group",
          phase: "cancellations",
        }),
      );

      elapsed = 300;
      if (failure) {
        first.reject(new Error("network"));
      } else {
        first.resolve({ request: { orderHash: "0xcancel-request" } });
      }

      expect(await reconciliation).toBe(!failure);
      expect(apiGetPending).toHaveBeenCalledTimes(2);
      expect(intents[0].nonce).toBe(firstNonce);
      expect(intents[0].status).toBe(failure ? "unknown" : "completed");
      expect(debug).toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation: "quote-submission-group",
          phase: "cancellations",
          assetId: "123",
          epoch: "4",
          candidates: 2,
          rejectedTasks: 0,
          durationMs: 300,
          outcome: "returned",
        }),
      );
      expect(botContext.orderIntents.getOutstanding("cancel")).toEqual(failure ? [intents[0]] : []);
    },
  );

  it("rechecks targets after cancellation reconciliation", async () => {
    Object.assign(botContext.config, { LEVELS_PER_SIDE: 1 });
    addPendingBuy("keep-buy", 500_000, 50_000_000);
    addPendingBuy("cancel-buy", 300_000);
    const response = deferred<{ data: { status: string } }>();
    const started = deferred<void>();
    apiCancelOrder.mockImplementationOnce(() => {
      started.resolve();
      return response.promise;
    });

    const batch = runBatch();
    await started.promise;
    setFairValue(600_000);
    response.resolve({ data: { status: "CANCELLED" } });

    expect(await batch).toBe("reprice");
    expect(apiCancelOrder).toHaveBeenCalledOnce();
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("retains an unknown request when its response fails during a price move", async () => {
    addPendingBuy("old-buy-1", 300_000);
    addPendingBuy("old-buy-2", 200_000);
    const response = deferred<typeof replaced>();
    const remainingResponse = deferred<typeof replaced>();
    const started = deferred<void>();
    apiCancelReplaceOrder
      .mockImplementationOnce(() => {
        started.resolve();
        return response.promise;
      })
      .mockImplementationOnce(() => remainingResponse.promise);

    let finished = false;
    const batch = runBatch().then((result) => {
      finished = true;
      return result;
    });
    await started.promise;
    const intent = botContext.orderIntents.getOutstanding("cancel-replace")[0];
    const nonce = intent.nonce;
    setFairValue(600_000);
    response.reject(new Error("network"));
    await vi.advanceTimersByTimeAsync(0);
    expect(intent.status).toBe("unknown");
    expect(finished).toBe(false);
    expect(botContext.orderIntents.getOutstanding("cancel-replace")[1].status).toBe("attempted");
    remainingResponse.resolve(replaced);

    expect(await batch).toBe("reprice");
    expect(intent.status).toBe("unknown");
    expect(intent.nonce).toBe(nonce);
    expect(botContext.orderIntents.getOutstanding()).toEqual([intent]);
    expect(apiCancelReplaceOrder).toHaveBeenCalledTimes(2);
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it.each(["place", "cancel-replace"] as const)(
    "does not reuse a conflicting unknown %s intent",
    async (kind) => {
      if (kind === "cancel-replace") addPendingBuy("old-buy", 300_000);
      const intent = botContext.orderIntents.getOrCreate(
        kind === "place"
          ? {
              kind,
              assetId: "123",
              epoch: 4n,
              slot: "buy:500000",
              side: "buy",
              price: 500_000,
              size: 1_000_000,
              timeInForce: 3n,
            }
          : {
              kind,
              assetId: "123",
              epoch: 4n,
              slot: "buy:450000",
              side: "buy",
              price: 450_000,
              size: 1_000_000,
              targetOrderHash: "old-buy",
            },
      );
      botContext.orderIntents.markAttempted(intent);
      botContext.orderIntents.markUnknown(intent);
      await vi.advanceTimersByTimeAsync(1_000);
      const nonce = intent.nonce;

      await runBatch();

      const submit = kind === "place" ? apiSendOrder : apiCancelReplaceOrder;
      expect(submit.mock.calls.some(([, order]) => order.nonce === nonce)).toBe(false);
      expect(intent.nonce).toBe(nonce);
      expect(intent.status).toBe("unknown");
      expect(botContext.orderIntents.getOutstanding()).toContain(intent);
    },
  );
});

describe("unknown order request recovery", () => {
  function setup(kind: "place" | "cancel" | "cancel-replace" = "place") {
    const bot = createBotContext({ ASSET_ID: "123" });
    const intent = bot.orderIntents.getOrCreate({
      kind,
      assetId: "123",
      epoch: 4n,
      slot: "old-target",
      side: "buy",
      price: 300_000,
      size: 1,
      targetOrderHash: "0xold",
    });
    bot.orderIntents.markAttempted(intent);
    intent.expectedOrderHash = "0xorder";
    bot.orderIntents.markUnknown(intent, "0xrequest");
    return { bot, intent, recover: () => runWithBotContext(bot, recoverUnknownOrderIntents) };
  }

  it.each(["place", "cancel", "cancel-replace"] as const)(
    "saves a completed %s result without completing the intent or changing balances",
    async (kind) => {
      const { bot, intent, recover } = setup(kind);
      const status = {
        hash: "0xrequest",
        kind: kind === "place" ? "placement" : kind === "cancel" ? "cancellation" : kind,
        processingStatus: "completed",
        outcome: "rejected",
      };
      apiGetOrderStatus.mockResolvedValue(status);
      await expect(recover()).resolves.toBe(false);
      expect(apiGetOrderStatus).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1_000);
      const balance = bot.state.baseBal;

      await expect(recover()).resolves.toBe(true);

      expect(apiGetOrderStatus).toHaveBeenCalledExactlyOnceWith("0xrequest");
      expect(intent.recoveryStatus).toBe(status);
      expect(intent.status).toBe("unknown");
      expect(bot.state.baseBal).toBe(balance);
      expect(bot.orderIntents.canAttempt(intent, Date.now() + 60_000)).toBe(false);
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(recover()).resolves.toBe(true);
      expect(apiGetOrderStatus).toHaveBeenCalledOnce();
      expect(apiSendOrder).not.toHaveBeenCalled();
      expect(apiCancelOrder).not.toHaveBeenCalled();
      expect(apiCancelReplaceOrder).not.toHaveBeenCalled();
    },
  );

  it.each(["pending", "unknown", "error", "wrong-kind", "no-outcome"])(
    "keeps reservations and throttles polling after %s",
    async (result) => {
      const { bot, intent, recover } = setup();
      if (result === "error") apiGetOrderStatus.mockRejectedValue(new Error("network"));
      else
        apiGetOrderStatus.mockResolvedValue({
          hash: "0xrequest",
          kind: result === "wrong-kind" ? "cancellation" : "placement",
          processingStatus: ["pending", "unknown"].includes(result) ? result : "completed",
          outcome: result === "no-outcome" ? null : "accepted",
        });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(recover()).resolves.toBe(false);
      expect(intent.recoveryStatus).toBeNull();
      expect(bot.orderIntents.getOutstanding()).toEqual([intent]);
      await expect(recover()).resolves.toBe(false);
      expect(apiGetOrderStatus).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(recover()).resolves.toBe(false);
      expect(apiGetOrderStatus).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["accepted", "completed"] as const)(
    "ignores a status response after the stream marks the intent %s",
    async (confirmed) => {
      const { bot, intent, recover } = setup();
      type Status = {
        hash: string;
        kind: string;
        processingStatus: string;
        outcome: string;
      };
      let resolve!: (status: Status) => void;
      apiGetOrderStatus.mockReturnValue(
        new Promise<Status>((done) => {
          resolve = done;
        }),
      );
      await vi.advanceTimersByTimeAsync(1_000);
      const task = recover();
      if (confirmed === "accepted") bot.orderIntents.markAccepted(intent, "0xrequest");
      else bot.orderIntents.markCompleted(intent);
      resolve({
        hash: "0xrequest",
        kind: "placement",
        processingStatus: "completed",
        outcome: "rejected",
      });
      await expect(task).resolves.toBe(false);
      expect(intent.recoveryStatus).toBeNull();
      expect(intent.status).toBe(confirmed);
    },
  );

  it("uses the order hash only for placements when the request hash is missing", async () => {
    for (const kind of ["place", "cancel", "cancel-replace"] as const) {
      const { intent, recover } = setup(kind);
      intent.requestHash = null;
      apiGetOrderStatus.mockReset().mockResolvedValue({ processingStatus: "unknown" });
      await vi.advanceTimersByTimeAsync(1_000);
      await expect(recover()).resolves.toBe(false);
      if (kind === "place") expect(apiGetOrderStatus).toHaveBeenCalledExactlyOnceWith("0xorder");
      else expect(apiGetOrderStatus).not.toHaveBeenCalled();
    }
  });
});

describe("recovered request reconciliation", () => {
  async function setup(
    kind: "place" | "cancel" | "cancel-replace",
    outcome: OrderStatusResponse["outcome"],
    live: string[] = [],
  ) {
    const { prepareOwnOrder } = await import("../src/runtime/ownOrders.js");
    const bot = createBotContext({ ASSET_ID: "123" });
    bot.state.epoch = 4n;
    const intent = bot.orderIntents.getOrCreate({
      kind,
      assetId: "123",
      epoch: 4n,
      slot: "bid",
      side: "buy",
      price: 400_000,
      size: 10,
      targetOrderHash: "old",
    });
    runWithBotContext(bot, () => prepareOwnOrder(intent, "new"));
    bot.orderIntents.markAttempted(intent);
    bot.orderIntents.markUnknown(intent, "request");
    const receipt: OrderStatusResponse = {
      hash: "request",
      kind: kind === "place" ? "placement" : kind === "cancel" ? "cancellation" : kind,
      processingStatus: "completed",
      outcome,
    };
    intent.recoveryStatus = receipt;
    const snapshot = {
      assetId: 123n,
      epoch: 4n,
      seqId: 10n,
      buys: live.map((id): PendingOrder => ({
        id,
        epoch: 4n,
        side: "buy",
        price: 400_000,
        size: 10,
        time: 1,
      })),
      sells: [],
    };
    apiGetPending.mockResolvedValue(snapshot);
    apiGetBalance.mockResolvedValue({ balance: 100n, pending: 0n, txId: 5n });
    apiGetPosition.mockResolvedValue({
      assetId: 123n,
      epoch: 4n,
      bookSeqId: 10n,
      txId: 5n,
      size: 7n,
      side: false,
    });
    return {
      bot,
      intent,
      receipt,
      snapshot,
      refresh: () =>
        runWithBotContext(bot, () => refreshPrivateState({ address: "account" } as never)),
    };
  }

  it.each([
    ["place", "accepted", ["new"], "order-accepted"],
    ["place", "accepted", [], "order-accepted"],
    ["place", "rejected", [], "order-rejected"],
    ["cancel", "cancelled", [], "cancel-succeeded"],
    ["cancel", "cancel-failed", ["old"], "cancel-failed"],
    ["cancel-replace", "replaced", ["new"], "cancel-replace-succeeded"],
    ["cancel-replace", "replaced", [], "cancel-replace-succeeded"],
    ["cancel-replace", "cancelled-replacement-rejected", [], "cancel-succeeded-replacement-failed"],
    ["cancel-replace", "cancel-replace-failed", ["old"], "replacement-failed"],
  ] as const)("resolves %s / %s against live orders %j", async (kind, outcome, live, expected) => {
    const { bot, intent, refresh } = await setup(kind, outcome, [...live]);
    await expect(refresh()).resolves.toBe(10n);
    expect(intent.status).toBe("completed");
    expect(intent.outcome).toBe(expected);
    expect(bot.orderIntents.getOutstanding()).toEqual([]);
    expect([...bot.state.pending.keys()]).toEqual(live);
    expect(bot.state.invBase).toBe(7);
    expect(bot.state.accountBalance).toBe(100);
    expect(bot.state.ownOrders.orders.get("new")?.status).not.toBe("submitted");
    await refresh();
    expect(bot.state.invBase).toBe(7);
    expect(bot.state.accountBalance).toBe(100);
    if (expected.includes("failed") || expected === "order-rejected") {
      if (kind !== "cancel")
        expect(
          bot.quoteCooldowns.isCoolingDown({
            assetId: "123",
            epoch: 4n,
            quoteSlot: "bid",
          }),
        ).toBe(true);
    }
  });

  it.each([
    ["place", "rejected", ["new"]],
    ["cancel", "cancelled", ["old"]],
    ["cancel-replace", "replaced", ["old", "new"]],
    ["cancel-replace", "cancelled-replacement-rejected", ["new"]],
    ["cancel-replace", "cancel-replace-failed", ["new"]],
  ] as const)("retains conflicting %s / %s", async (kind, outcome, live) => {
    const { bot, intent, receipt, refresh } = await setup(kind, outcome, [...live]);
    await refresh();
    expect(intent.status).toBe("unknown");
    expect(intent.recoveryStatus).toBe(receipt);
    expect(bot.orderIntents.getOutstanding()).toEqual([intent]);
  });

  it.each(["network", "old-position", "old-orders", "old-balance"])(
    "keeps the receipt through a failed refresh (%s) and resolves it on retry",
    async (failure) => {
      const { bot, intent, receipt, refresh } = await setup("place", "accepted", ["new"]);
      if (failure === "network") apiGetBalance.mockRejectedValueOnce(new Error("network"));
      if (failure === "old-position") bot.state.inventorySeq = { epoch: 4n, seqId: 11n };
      if (failure === "old-orders") bot.state.ownOrders.seqId = 11n;
      if (failure === "old-balance")
        bot.state.balanceTracking.snapshot = { txId: 6n, balance: 100n };
      await expect(refresh()).resolves.toBeNull();
      expect(intent.status).toBe("unknown");
      expect(intent.recoveryStatus).toBe(receipt);
      bot.state.inventorySeq = null;
      bot.state.ownOrders.seqId = null;
      apiGetBalance.mockResolvedValue({ balance: 100n, pending: 0n, txId: 6n });
      await expect(refresh()).resolves.toBe(10n);
      expect(intent.status).toBe("completed");
    },
  );

  it("waits for a new refresh if the receipt arrives during the snapshot requests", async () => {
    const { intent, receipt, snapshot, refresh } = await setup("place", "accepted", ["new"]);
    intent.recoveryStatus = null;
    let resolve!: (value: typeof snapshot) => void;
    apiGetPending.mockReturnValueOnce(
      new Promise<typeof snapshot>((done) => {
        resolve = done;
      }),
    );
    const task = refresh();
    intent.recoveryStatus = receipt;
    resolve(snapshot);
    await task;
    expect(intent.status).toBe("unknown");
    await refresh();
    expect(intent.status).toBe("completed");
  });

  it("retains a terminal order receipt while the snapshot still shows that order live", async () => {
    const { intent, receipt, refresh } = await setup("place", "accepted", ["new"]);
    receipt.order = {
      hash: "new",
      status: "filled",
      originalSize: 10n,
      filledSize: 10n,
      remainingSize: 0n,
      cancelledSize: 0n,
    };
    await refresh();
    expect(intent.status).toBe("unknown");
  });

  it("recovers an ambiguous replacement through the coordinator and retries a failed refresh", async () => {
    const { bot, intent, receipt } = await setup("cancel-replace", "cancel-replace-failed", [
      "old",
    ]);
    bot.config.IS_TAKER = true;
    intent.recoveryStatus = null;
    apiGetOrderStatus.mockResolvedValue(receipt);
    apiGetBalance.mockRejectedValueOnce(new Error("network"));
    const localBook = createLocalOrderBookState(123n);
    bot.state.book = { assetId: 123n, epoch: 4n, seqId: 10n, ts: 1n, bids: [], asks: [] };
    installBookSnapshot(localBook, bot.state.book);
    const ctx = {
      wallet: { address: "account" } as never,
      queue: new RuntimeEventQueue(),
      localBook,
      privateStream: { seqId: 10n, disconnected: false, requiredSnapshotSeq: 0n, buffered: [] },
      nextEpochCheck: Date.now() + 60_000,
      epochRefreshRequested: false,
      nextPrivateRefresh: Date.now() + 60_000,
      balanceRefreshPending: false,
      nextQuote: Date.now() + 60_000,
      nextAggression: Date.now() + 60_000,
      bookReady: true,
      assetReady: true,
    };
    const first = runWithBotContext(bot, () => runCoordinatorStep(ctx));
    await vi.advanceTimersByTimeAsync(1_000);
    await first;
    expect(intent.status).toBe("unknown");
    expect(intent.recoveryStatus).toBe(receipt);
    expect(apiGetOrderStatus).toHaveBeenCalledExactlyOnceWith("request");

    const retry = runWithBotContext(bot, () => runCoordinatorStep(ctx));
    await vi.advanceTimersByTimeAsync(1_000);
    await retry;
    expect(intent.status).toBe("completed");
    expect(intent.outcome).toBe("replacement-failed");
    expect(bot.orderIntents.getOutstanding()).toEqual([]);
    expect(bot.state.pending.has("old")).toBe(true);
    expect(bot.state.ownOrders.orders.has("new")).toBe(false);
    expect(apiGetOrderStatus).toHaveBeenCalledOnce();
    expect(apiGetPending).toHaveBeenCalledTimes(2);
    expect(apiCancelReplaceOrder).not.toHaveBeenCalled();
    expect(apiSendOrder).not.toHaveBeenCalled();
  });

  it("allows normal snapshot confirmation after a late HTTP acceptance", async () => {
    const { bot, intent, refresh } = await setup("place", "accepted", ["new"]);
    bot.orderIntents.markAccepted(intent, "request");
    await refresh();
    expect(intent.status).toBe("completed");
  });
});

describe("order intent reconciliation", () => {
  it("retries a pending cancellation with its original nonce and waits for it to disappear", async () => {
    const orderHash = "0xpending-cancel-test";
    const intent = ORDER_INTENTS.getOrCreate({
      kind: "cancel",
      assetId: "123",
      epoch: 4n,
      slot: `cancel-${orderHash}`,
      targetOrderHash: orderHash,
    });
    apiCancelOrder.mockResolvedValue({ request: { orderHash: "0xcancel" } });
    apiGetPending
      .mockResolvedValueOnce({ epoch: 4n, buys: [{ id: orderHash }], sells: [] })
      .mockResolvedValueOnce({ epoch: 4n, buys: [], sells: [] });

    const ready = await reconcileOrderIntents({ address: "0xwallet" } as never);

    expect(ready).toBe(true);
    expect(apiCancelOrder).toHaveBeenCalledWith(
      expect.anything(),
      4n,
      orderHash,
      intent.nonce,
      expect.any(Function),
    );
    expect(ORDER_INTENTS.getOutstanding("cancel")).not.toContainEqual(intent);
  });

  it("blocks new orders while a cancellation target remains pending", async () => {
    const orderHash = "0xstill-pending-cancel-test";
    ORDER_INTENTS.getOrCreate({
      kind: "cancel",
      assetId: "123",
      epoch: 4n,
      slot: `cancel-${orderHash}`,
      targetOrderHash: orderHash,
    });
    apiCancelOrder.mockResolvedValue({ request: { orderHash: "0xcancel" } });
    apiGetPending.mockResolvedValue({ epoch: 4n, buys: [{ id: orderHash }], sells: [] });

    await expect(reconcileOrderIntents({ address: "0xwallet" } as never)).resolves.toBe(false);
  });
});
