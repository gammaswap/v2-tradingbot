import { RUNTIME_CFG as CFG, RUNTIME_STATE as STATE } from "./context.js";
import {
  apiCancelOrder,
  apiCancelReplaceOrder,
  apiClaim,
  apiGetBalance,
  apiGetClaimable,
  apiGetAsset,
  apiGetPending,
  apiGetPosition,
  apiSendOrder,
} from "../api/api.js";
import {
  errorMessage,
  jitter,
  nowMs,
  sleep,
  clamp,
  roundToTick,
  roundToOrderLot,
} from "../utils/utils.js";
import {
  midPrice,
  referencePrice,
  shouldPauseForFairValue,
  shouldPauseForAggression,
  buildTargetLadderPrices,
  LADDER_PRICE_MODEL,
  distributeTotalSizeAcrossLadder,
  chooseAggressionSide,
  depthToWipe,
  canAggressBuy,
  canAggressSell,
  capOrderSizeByMargin,
  calculateCurrentRiskAversion,
  calculateBidAndAsk,
  calculateInventorySkew,
  calculateTotalSizes,
} from "./strategy.js";
import { Wallet, ZeroHash } from "ethers";
import { markFairValueStale, refreshFairValueFromCachedOracle } from "./fairValue.js";
import type { PendingOrder, AssetEpochCheckResult, BookSnapshot } from "../utils/types.js";
import { TimeInForce } from "@gammaswap/v2-exchange-sdk";
import { makeQuoteSlot, planOrders } from "./orderPlanner.js";
import { canTradeCurrentAsset, isCurrentEpochExpired } from "./tradingGuards.js";
import { prepareOwnOrder, finishIntentSubmission, reconcileOwnOrderSnapshot } from "./ownOrders.js";
import { applyPositionSnapshot } from "./inventory.js";
import { reconcileAssetEpoch } from "./assetLifecycle.js";
import { RUNTIME_ORDER_INTENTS as ORDER_INTENTS } from "./context.js";
import {
  handleCancelReplaceResponse,
  handleCancelResponse,
  handleOrderExpiryError,
  handlePlaceOrderResponse,
} from "./intentResponses.js";
import { RUNTIME_QUOTE_COOLDOWNS as QUOTE_COOLDOWNS } from "./context.js";
import { protocolValueToSafeNumber } from "../utils/protocolMath.js";
import { PROTOCOL_TICK_SIZE } from "../utils/protocolPrice.js";
import { Logger } from "../utils/logger.js";

const logger = new Logger("loops");

/**
 * Whether this bot's asset has resting orders in `epoch`. The account's
 * pending balance is not used because it includes orders from every asset
 * traded on the account.
 */
export async function hasPendingOrders(epoch: bigint = STATE.epoch) {
  const pending = await apiGetPending(STATE.account, epoch);
  const count = pending.buys.length + pending.sells.length;
  logger.info("cleanUpAllOrders:resting orders", { epoch: epoch.toString(), count });
  return count > 0;
}

export async function cleanUpAllOrders(wallet: Wallet) {
  let done = false;
  let tryCount = 0;
  while (!done) {
    if (await hasPendingOrders()) {
      await sleep(1000);
      logger.info("cleanUpAllOrders:cancel all orders >> tryCount:", tryCount);
      await cancelAllOrders(wallet);
      tryCount++;
    } else {
      logger.info("cleanUpAllOrders:done");
      done = true;
    }
    if (tryCount >= 10) {
      logger.info("cleanUpAllOrders:cancel all orders >> max tryCount reached");
      done = true;
    }
    await sleep(1000 * 2);
  }
}

// Orders are only placed at STATE.epoch, so resting orders can only be in the
// bot's recent epochs. The scans below otherwise stop only when the account's
// pending balance clears, which never happens while another asset on the same
// account is quoting.
const CANCEL_SCAN_LOOKBACK_EPOCHS = 3n;

function cancelScanFloor(startingEpoch: bigint): bigint {
  const lowest = STATE.epoch < startingEpoch ? STATE.epoch : startingEpoch;
  return lowest > CANCEL_SCAN_LOOKBACK_EPOCHS ? lowest - CANCEL_SCAN_LOOKBACK_EPOCHS : 0n;
}

export async function cancelAllOrders(wallet: Wallet, startingEpoch: bigint = STATE.epoch) {
  let epoch = startingEpoch;
  const floor = cancelScanFloor(startingEpoch);
  let done = false;
  logger.info("==============cancelAllOrders:start", epoch, "========================");
  while (!done && epoch >= floor) {
    logger.info("cancelAllOrders:epoch:", epoch);
    // look for pending orders
    const pending = await apiGetPending(STATE.account, epoch);
    if (pending.buys.length > 0 || pending.sells.length > 0) {
      // has pending orders, send cancel all
      logger.info(
        "cancelAllOrders:cancel all orders >> pending.buys:",
        pending.buys.length,
        "pending.sells:",
        pending.sells.length,
        "epoch:",
        epoch,
      );
      await apiCancelOrder(wallet, epoch, ZeroHash);
      epoch--;
    } else {
      logger.info("cancelAllOrders:skipping: epoch:", epoch);
      epoch--;
    }
    await sleep(1000 * 3);

    const resp = await apiGetBalance();
    if (resp.pending < CFG.DUST_BALANCE) {
      logger.warn("Error: Pending balance > 0, pending:", resp.pending);
      done = true;
      return;
    }

    await sleep(1000 * 3);
  }
  logger.info("==============cancelAllOrders:end", epoch, "========================");
}

/**
 * Cancels orders during graceful process shutdown without relying on the
 * account-balance cleanup loop. A zero order hash means cancel-all for the
 * specified asset and epoch. Pending-order snapshots are checked after each
 * request because an accepted cancel request may still be processing.
 */
export async function cancelAllOpenOrdersOnShutdown(
  wallet: Wallet,
  startingEpoch: bigint = STATE.epoch,
): Promise<void> {
  const maxAttempts = 5;
  const retryDelayMs = 1_000;

  // Fast path: pending balance is the collateral reserved by open orders.
  // When it is below the dust threshold, there is no reason to scan every
  // historical epoch for orders.
  const initialBalance = await apiGetBalance();
  if (initialBalance.pending < CFG.DUST_BALANCE) {
    logger.info("shutdown cancellation complete: no pending balance", {
      pending: initialBalance.pending.toString(),
    });
    return;
  }

  const floor = cancelScanFloor(startingEpoch);
  for (let epoch = startingEpoch; epoch >= floor; epoch--) {
    let pending = await apiGetPending(STATE.account, epoch);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (pending.buys.length === 0 && pending.sells.length === 0) break;

      logger.info("submitting shutdown cancel-all", {
        epoch: epoch.toString(),
        buys: pending.buys.length,
        sells: pending.sells.length,
        attempt,
      });
      await apiCancelOrder(wallet, epoch, ZeroHash);

      await sleep(retryDelayMs);
      pending = await apiGetPending(STATE.account, epoch);
    }

    if (pending.buys.length > 0 || pending.sells.length > 0) {
      logger.error("shutdown could not confirm all orders cancelled", {
        epoch: epoch.toString(),
        buys: pending.buys.length,
        sells: pending.sells.length,
      });
    }

    // Once the exchange reports no meaningful pending balance, there is
    // no need to inspect older epochs.
    const balance = await apiGetBalance();
    if (balance.pending < CFG.DUST_BALANCE) {
      logger.info("shutdown cancellation complete", {
        pending: balance.pending.toString(),
        lastCheckedEpoch: epoch.toString(),
      });
      return;
    }
  }

  logger.error("shutdown cancellation finished with pending balance remaining");
}

export async function runAssetEpochCheck(wallet: Wallet): Promise<AssetEpochCheckResult> {
  logger.info("=============runAssetEpochCheck:start============================");
  const currentAsset = await apiGetAsset();
  const result = await reconcileAssetEpoch(STATE, currentAsset, wallet, {
    getClaimable: async (epoch) => (await apiGetClaimable(epoch)).claimable,
    claim: async (claimWallet, epoch) => apiClaim(claimWallet, epoch),
    hasPendingOrders,
    cancelAllOrders,
    refreshFairValue: () => {
      refreshFairValueFromCachedOracle();
    },
    markResolved: markFairValueStale,
  });
  logger.info("asset refreshed:", STATE.asset);
  logger.info("=============runAssetEpochCheck:end============================");
  return result;
}

export async function refreshPrivateState(wallet: Wallet): Promise<bigint | null> {
  const epoch = STATE.epoch;
  logger.info(
    "=============refreshPrivateState:start",
    epoch.toString(),
    "============================",
  );

  try {
    const acknowledged = ORDER_INTENTS.getOutstanding().filter(
      (intent) => intent.status === "accepted",
    );
    const [pendingResp, balance, position] = await Promise.all([
      apiGetPending(wallet.address, epoch),
      apiGetBalance(),
      apiGetPosition(epoch),
    ]);

    // Do not apply a snapshot for an epoch that changed while requests were pending.
    if (
      STATE.epoch !== epoch ||
      position.epoch !== epoch ||
      position.assetId !== BigInt(CFG.ASSET_ID)
    )
      return null;

    const ordersApplied = reconcileOwnOrderSnapshot(pendingResp, acknowledged);
    STATE.accountBalance = protocolValueToSafeNumber(balance.balance, "account balance");
    STATE.baseBal = protocolValueToSafeNumber(
      balance.balance - balance.pending,
      "available base balance",
    );
    if (position.bookSeqId == null) return null;
    const positionApplied = applyPositionSnapshot(position);
    logger.info("trading state refreshed:", {
      pending: STATE.pending.size,
      baseBal: STATE.baseBal,
      invBase: STATE.invBase,
    });
    if (!ordersApplied || !positionApplied) return null;
    return pendingResp.seqId < position.bookSeqId ? pendingResp.seqId : position.bookSeqId;
  } catch (e: unknown) {
    logger.warn("private state refresh error:", errorMessage(e));
    return null;
  }
}

export async function cancelQuotesForExpiredEpoch(wallet: Wallet): Promise<void> {
  if (!isCurrentEpochExpired(STATE)) return;
  try {
    if (await hasPendingOrders()) {
      await apiCancelOrder(wallet, STATE.epoch, ZeroHash);
    }
  } catch (error: unknown) {
    logger.warn("expired-epoch cancellation failed:", errorMessage(error));
  }
}

/**
 * Pausing alone leaves existing quotes resting at prices derived from the last
 * reference price. Cancel them once per stale episode; a failed cancel is
 * retried on the next call.
 */
export async function cancelQuotesWhileStale(wallet: Wallet) {
  try {
    if (await hasPendingOrders()) {
      await sleep(1000);
      await apiCancelOrder(wallet, STATE.epoch, ZeroHash);
      logger.warn("reference price stale: cancelled resting quotes", {
        epoch: STATE.epoch.toString(),
      });
    }
  } catch (e: unknown) {
    logger.warn("reference price stale: cancel-all failed, will retry", errorMessage(e));
  } finally {
    await sleep(1000 * 2);
  }
}

function calculateMakerQuotePrices(book: BookSnapshot) {
  const ownOrderIds = new Set(STATE.pending.keys());
  const bookMid = midPrice(book, ownOrderIds);
  const refPrice = referencePrice(book, ownOrderIds);
  const gamma = calculateCurrentRiskAversion(STATE.asset!);
  const inventorySkew = calculateInventorySkew(gamma, STATE.invBase, refPrice);
  const calculatedBidAsk = calculateBidAndAsk(refPrice, inventorySkew, CFG.LOGIT_HALF_SPREAD);
  const calculatedMid = (calculatedBidAsk.bid + calculatedBidAsk.ask) / 2;
  const calculatedTargets = buildTargetLadderPrices(
    book,
    refPrice,
    calculatedBidAsk.bid,
    calculatedBidAsk.ask,
    CFG.LADDER_PRICE_MODEL === LADDER_PRICE_MODEL.GROWTH_SPACE
      ? LADDER_PRICE_MODEL.GROWTH_SPACE
      : LADDER_PRICE_MODEL.EQUIDISTANT,
    ownOrderIds,
  );

  return {
    bookMid,
    refPrice,
    gamma,
    inventorySkew,
    calculatedBidAsk,
    calculatedMid,
    calculatedTargets,
  };
}

function quotePricesMoved(previous: readonly number[], current: readonly number[]): boolean {
  // Matches the current default price tolerance in shouldCancelReplace().
  const tolerance = PROTOCOL_TICK_SIZE * 10; // This could potentially be a config variable
  return (
    previous.length !== current.length ||
    previous.some((price, index) => Math.abs(price - current[index]) > tolerance)
  );
}

async function submitQuoteGroup<T>(
  instructions: readonly T[],
  submit: (instruction: T) => Promise<void>,
): Promise<void> {
  const results = await Promise.allSettled(instructions.map(submit));

  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason instanceof Error ? result.reason : new Error(errorMessage(result.reason));
    }
  }
}

export async function runQuoteMaintenance(wallet: Wallet): Promise<"reprice" | "paused" | void> {
  if (CFG.IS_TAKER) {
    logger.debug("quote maintenance skipped: bot is configured as taker");
    return;
  }
  logger.info("=============runQuoteMaintenance:start============================");
  const book = STATE.book;
  if (!book) return;
  if (!canTradeCurrentAsset(STATE)) {
    logger.info("quote maintenance skipped: current asset is unavailable or resolved");
    return;
  }
  if (shouldPauseForFairValue(book)) {
    logger.warn("quote maintenance skipped: reference price is stale or unavailable");
    await cancelQuotesWhileStale(wallet);
    return;
  }

  await reconcileCancelReplaceIntents(wallet);
  await reconcilePlaceIntents(wallet);

  if (!canTradeCurrentAsset(STATE)) return;
  if (shouldPauseForFairValue(book)) return "paused";

  const batchEpoch = STATE.epoch;
  const batchInventory = STATE.invBase;
  const {
    bookMid,
    refPrice,
    gamma,
    inventorySkew,
    calculatedBidAsk,
    calculatedMid,
    calculatedTargets,
  } = calculateMakerQuotePrices(book);
  logger.debug(
    "book >> bids:",
    book.bids.length,
    "asks:",
    book.asks.length,
    " total:",
    book.asks.length + book.bids.length,
    "mid:",
    bookMid,
    "reference:",
    refPrice,
    "calculatedBidAsk:",
    calculatedBidAsk,
    "calculatedMid:",
    calculatedMid,
    "gamma:",
    gamma,
    "inventorySkew:",
    inventorySkew,
    "fairValue:",
    STATE.fairValue?.protocolPrice,
    "oracleStale:",
    STATE.oracle.stale,
  );
  logger.debug("calculated target ladder:", calculatedTargets);
  const { bids: targetBidPrices, asks: targetAskPrices } = calculatedTargets;
  const { bidSize, askSize } = calculateTotalSizes(STATE.asset!);
  STATE.quoteModel = {
    updatedAtMs: Date.now(),
    bookMid,
    referencePrice: refPrice,
    gamma,
    inventorySkew,
    calculatedBid: calculatedBidAsk.bid,
    calculatedAsk: calculatedBidAsk.ask,
    calculatedMid,
    bidSize,
    askSize,
  };
  const bidSizes = distributeTotalSizeAcrossLadder(bidSize, targetBidPrices, "buy");
  const askSizes = distributeTotalSizeAcrossLadder(askSize, targetAskPrices, "sell");
  logger.debug(
    "targetBids:",
    targetBidPrices,
    "\ntargetAsks:",
    targetAskPrices,
    "\nbidSizes:",
    bidSizes,
    "\naskSizes:",
    askSizes,
  );
  const pendingBids = Array.from(STATE.pendingBuys.values()) as PendingOrder[];
  const pendingSells = Array.from(STATE.pendingSells.values()) as PendingOrder[];
  const {
    cancelReplaces: buyCancelReplaces,
    cancels: buyCancels,
    newOrders: buyNewOrders,
  } = planOrders(pendingBids, targetBidPrices, bidSizes, "buy");
  const {
    cancelReplaces: sellCancelReplaces,
    cancels: sellCancels,
    newOrders: sellNewOrders,
  } = planOrders(pendingSells, targetAskPrices, askSizes, "sell");

  const checkBatch = (): "current" | "reprice" | "paused" => {
    const currentBook = STATE.book;
    if (
      !currentBook ||
      !canTradeCurrentAsset(STATE) ||
      STATE.epoch !== batchEpoch ||
      shouldPauseForFairValue(currentBook)
    ) {
      return "paused";
    }

    if (STATE.invBase !== batchInventory) return "reprice";
    const latest = calculateMakerQuotePrices(currentBook);
    if (
      quotePricesMoved(targetBidPrices, latest.calculatedTargets.bids) ||
      quotePricesMoved(targetAskPrices, latest.calculatedTargets.asks)
    ) {
      return "reprice";
    }

    return "current";
  };

  const cancelReplaces = buyCancelReplaces.concat(sellCancelReplaces);
  const beforeReplacements = checkBatch();
  if (beforeReplacements !== "current") return beforeReplacements;

  await submitQuoteGroup(cancelReplaces, async (instr) => {
    const quoteSlot = instr.quoteSlot ?? makeQuoteSlot(instr.side, instr.price);
    const existingReplacement = ORDER_INTENTS.getOutstanding("cancel-replace").find(
      (intent) =>
        intent.kind === "cancel-replace" &&
        intent.epoch === batchEpoch &&
        intent.targetOrderHash === instr.cancelId,
    );
    if (existingReplacement && existingReplacement.status !== "unknown") {
      return;
    }
    if (existingReplacement && !ORDER_INTENTS.canAttempt(existingReplacement)) {
      return;
    }
    if (
      existingReplacement?.kind === "cancel-replace" &&
      (existingReplacement.side !== instr.side ||
        existingReplacement.price !== instr.price ||
        existingReplacement.size !== instr.size)
    ) {
      return;
    }
    const intent =
      existingReplacement ??
      ORDER_INTENTS.getOrCreate({
        kind: "cancel-replace",
        assetId: CFG.ASSET_ID,
        epoch: batchEpoch,
        slot: quoteSlot,
        side: instr.side,
        price: instr.price,
        size: instr.size,
        targetOrderHash: instr.cancelId,
        timeInForce: TimeInForce.ALO,
      });
    ORDER_INTENTS.markAttempted(intent);
    try {
      const response = await apiCancelReplaceOrder(
        wallet,
        {
          epoch: batchEpoch,
          orderHash: instr.cancelId,
          side: instr.side,
          price: instr.price,
          size: instr.size,
          allOrNothing: false,
          timeInForce: TimeInForce.ALO,
          nonce: intent.nonce,
          replacementNonce: intent.replacementNonce!,
        },
        (orderHash) => {
          prepareOwnOrder(intent, orderHash);
        },
      );
      handleCancelReplaceResponse(intent, response);
      logger.info(`cancel replace`, {
        price: instr.price,
        size: instr.size,
        side: instr.side,
        cancelId: instr.cancelId,
      });
    } catch (e: unknown) {
      if (!handleOrderExpiryError(intent, e)) {
        ORDER_INTENTS.markUnknown(intent);
      }
      logger.warn(
        `failed cancel replace cancelId: ${instr.cancelId}, price: ${instr.price}, ` +
          `size: ${instr.size}, side: ${instr.side}, error:`,
        errorMessage(e),
      );
    } finally {
      finishIntentSubmission(intent);
    }
  });

  const afterReplacements = checkBatch();
  if (afterReplacements !== "current") return afterReplacements;

  const cancels = buyCancels.concat(sellCancels);
  for (const orderHash of cancels) {
    ORDER_INTENTS.getOrCreate({
      kind: "cancel",
      assetId: CFG.ASSET_ID,
      epoch: STATE.epoch,
      slot: orderHash,
      targetOrderHash: orderHash,
    });
  }

  const cancellationsReady = await reconcileOrderIntents(wallet);
  const afterCancellations = checkBatch();
  if (afterCancellations !== "current") return afterCancellations;

  if (!cancellationsReady) {
    logger.warn("quote maintenance paused: unresolved cancellations remain");
    return;
  }

  const newOrders = buyNewOrders.concat(sellNewOrders);
  await submitQuoteGroup(newOrders, async (instr) => {
    const slot = instr.quoteSlot ?? makeQuoteSlot(instr.side, instr.price);
    if (
      QUOTE_COOLDOWNS.isCoolingDown({
        assetId: CFG.ASSET_ID,
        epoch: batchEpoch,
        quoteSlot: slot,
      })
    ) {
      return;
    }
    const existingPlace = ORDER_INTENTS.getOutstanding("place").find(
      (candidate) =>
        candidate.kind === "place" && candidate.epoch === batchEpoch && candidate.slot === slot,
    );
    if (
      existingPlace?.kind === "place" &&
      (existingPlace.side !== instr.side ||
        existingPlace.price !== instr.price ||
        existingPlace.size !== instr.size)
    ) {
      return;
    }
    if (
      existingPlace &&
      (existingPlace.status !== "unknown" || !ORDER_INTENTS.canAttempt(existingPlace))
    ) {
      return;
    }
    const intent =
      existingPlace ??
      ORDER_INTENTS.getOrCreate({
        kind: "place",
        assetId: CFG.ASSET_ID,
        epoch: batchEpoch,
        slot,
        side: instr.side,
        price: instr.price,
        size: instr.size,
        timeInForce: TimeInForce.ALO,
      });
    if (intent.kind !== "place") return;
    ORDER_INTENTS.markAttempted(intent);
    try {
      const response = await apiSendOrder(
        wallet,
        {
          epoch: batchEpoch,
          side: intent.side,
          price: intent.price,
          size: intent.size,
          tif: TimeInForce.ALO,
          nonce: intent.nonce,
        },
        (orderHash) => {
          prepareOwnOrder(intent, orderHash);
        },
      );
      handlePlaceOrderResponse(intent, response);
      logger.info("placed order", { price: instr.price, size: instr.size, side: instr.side });
    } catch (e: unknown) {
      if (!handleOrderExpiryError(intent, e)) {
        ORDER_INTENTS.markUnknown(intent);
      }
      logger.warn(
        `failed to place order price: ${instr.price}, size: ${instr.size}, side: ${instr.side}, error:`,
        errorMessage(e),
      );
    } finally {
      finishIntentSubmission(intent);
    }
  });

  const afterPlacements = checkBatch();
  if (afterPlacements !== "current") return afterPlacements;

  logger.info(
    "=============runQuoteMaintenance:end",
    new Date().toUTCString(),
    "============================",
  );
}

/**
 * Verifies that every outstanding ordinary cancellation has reached a
 * terminal target-order state before passive orders are placed. A target that
 * disappeared from pending orders is considered complete: it was canceled or
 * filled before the cancellation could finish.
 */
export async function reconcileOrderIntents(wallet: Wallet): Promise<boolean> {
  const cancellations = ORDER_INTENTS.getOutstanding("cancel");
  if (cancellations.length === 0) return true;

  const pendingByEpoch = new Map<string, Set<string>>();
  for (const intent of cancellations) {
    const epochKey = intent.epoch.toString();
    if (pendingByEpoch.has(epochKey)) continue;
    try {
      const pending = await apiGetPending(wallet.address, intent.epoch);
      pendingByEpoch.set(
        epochKey,
        new Set([
          ...pending.buys.map((order) => order.id),
          ...pending.sells.map((order) => order.id),
        ]),
      );
    } catch (e: unknown) {
      logger.warn(`unable to reconcile cancellations for epoch ${epochKey}:`, errorMessage(e));
      return false;
    }
  }

  let attemptedCancellation = false;

  await submitQuoteGroup(cancellations, async (intent) => {
    if (intent.kind !== "cancel") return;
    const pending = pendingByEpoch.get(intent.epoch.toString());
    if (pending?.has(intent.targetOrderHash)) {
      if (!ORDER_INTENTS.canAttempt(intent)) return;
      attemptedCancellation = true;
      ORDER_INTENTS.markAttempted(intent);
      try {
        const response = await apiCancelOrder(
          wallet,
          intent.epoch,
          intent.targetOrderHash,
          intent.nonce,
        );
        handleCancelResponse(intent, response);
        logger.info("cancellation submitted", {
          id: intent.targetOrderHash,
          attempt: intent.attempts,
        });
      } catch (e: unknown) {
        ORDER_INTENTS.markUnknown(intent);
        logger.warn(`failed to cancel id: ${intent.targetOrderHash}, error:`, errorMessage(e));
      }
    } else {
      ORDER_INTENTS.markCompleted(intent);
    }
  });

  // Re-read pending state after submitting cancellations. This prevents new
  // orders from being placed merely because the cancellation request was
  // accepted while the old order was still active.
  const remaining = ORDER_INTENTS.getOutstanding("cancel");
  if (remaining.length === 0) return true;
  if (!attemptedCancellation) return false;

  const verificationByEpoch = new Map<string, Set<string>>();

  for (const intent of remaining) {
    if (intent.kind !== "cancel") continue;
    const epochKey = intent.epoch.toString();
    try {
      let pendingIds = verificationByEpoch.get(epochKey);
      if (!pendingIds) {
        const result = await apiGetPending(wallet.address, intent.epoch);
        pendingIds = new Set([
          ...result.buys.map((order) => order.id),
          ...result.sells.map((order) => order.id),
        ]);
        verificationByEpoch.set(epochKey, pendingIds);
      }
      const stillPending = pendingIds?.has(intent.targetOrderHash) ?? false;
      if (!stillPending) ORDER_INTENTS.markCompleted(intent);
    } catch (e: unknown) {
      logger.warn(`unable to verify cancellation ${intent.targetOrderHash}:`, errorMessage(e));
    }
  }

  return ORDER_INTENTS.getOutstanding("cancel").length === 0;
}

/**
 * Passive orders do not need to reserve a quote slot forever after the API has
 * accepted them. Once the pending snapshot has observed the request hash, the
 * request is no longer retryable. If an accepted order is absent, it has also
 * reached a terminal state from the bot's perspective (filled, canceled, or
 * otherwise removed by the relayer).
 *
 * Unknown requests are kept retryable when they are absent because the bot
 * still does not know whether the original submission reached the relayer.
 */
export async function reconcilePlaceIntents(wallet: Wallet): Promise<void> {
  const places = ORDER_INTENTS.getOutstanding("place").filter(
    (intent) => intent.kind === "place" && intent.timeInForce !== TimeInForce.IOC,
  );
  if (places.length === 0) return;

  const pendingByEpoch = new Map<string, Set<string>>();
  for (const intent of places) {
    const epochKey = intent.epoch.toString();
    if (pendingByEpoch.has(epochKey)) continue;
    try {
      const pending = await apiGetPending(wallet.address, intent.epoch);
      pendingByEpoch.set(
        epochKey,
        new Set([
          ...pending.buys.map((order) => order.id),
          ...pending.sells.map((order) => order.id),
        ]),
      );
      if (intent.epoch === STATE.epoch) reconcileOwnOrderSnapshot(pending);
    } catch (e: unknown) {
      logger.warn(`unable to reconcile passive orders for epoch ${epochKey}:`, errorMessage(e));
    }
  }

  for (const intent of places) {
    if (intent.kind !== "place") continue;
    const pending = pendingByEpoch.get(intent.epoch.toString());
    const requestIsPending = intent.requestHash != null && pending?.has(intent.requestHash);
    if ((intent.status === "accepted" && !intent.expectedOrderHash) || requestIsPending) {
      ORDER_INTENTS.markCompleted(intent);
    }
  }
}

/**
 * A target order may have one unresolved cancel-replace at a time. Once the
 * target disappears from pending orders, the cancel leg has reached a terminal
 * state and a later quote pass may plan a new replacement if needed.
 */
export async function reconcileCancelReplaceIntents(wallet: Wallet): Promise<void> {
  const replacements = ORDER_INTENTS.getOutstanding("cancel-replace");
  const pendingByEpoch = new Map<string, Set<string>>();

  for (const intent of replacements) {
    if (intent.kind !== "cancel-replace") continue;
    const epochKey = intent.epoch.toString();
    if (pendingByEpoch.has(epochKey)) continue;
    try {
      const pending = await apiGetPending(wallet.address, intent.epoch);
      pendingByEpoch.set(
        epochKey,
        new Set([
          ...pending.buys.map((order) => order.id),
          ...pending.sells.map((order) => order.id),
        ]),
      );
      if (intent.epoch === STATE.epoch) reconcileOwnOrderSnapshot(pending);
    } catch (e: unknown) {
      logger.warn(`unable to reconcile cancel-replaces for epoch ${epochKey}:`, errorMessage(e));
    }
  }

  for (const intent of replacements) {
    if (intent.kind !== "cancel-replace") continue;
    const pending = pendingByEpoch.get(intent.epoch.toString());
    if (
      pending &&
      !pending.has(intent.targetOrderHash) &&
      (!intent.expectedOrderHash || pending.has(intent.expectedOrderHash))
    ) {
      ORDER_INTENTS.markCompleted(intent);
    }
  }
}

export async function runAggression(wallet: Wallet) {
  if (!CFG.IS_TAKER) {
    logger.debug("aggression skipped: bot is configured as maker");
    return;
  }
  const book = STATE.book;
  if (!book) return;
  if (!canTradeCurrentAsset(STATE)) {
    logger.info("aggression skipped: current asset is unavailable or resolved");
    return;
  }
  if (STATE.aggressionBlockedEpoch === STATE.epoch) return;
  if (shouldPauseForAggression(book)) {
    logger.info("aggression skipped: reference price is stale or unavailable");
    return;
  }

  const currTime = nowMs();
  const tradeDelay = jitter(CFG.AGGRESS_MS, CFG.AGGRESS_JITTER_MS);
  const msSinceLastTrade = currTime - STATE.lastTradeTime;
  if (msSinceLastTrade < tradeDelay) {
    logger.info("aggression skipped (trade delay)", { msSinceLastTrade, tradeDelay });
    return;
  }
  STATE.lastTradeTime = currTime;

  logger.info("========================runAggression:start==========================");
  const bookMid = midPrice(book);
  const refPrice = referencePrice(book);
  logger.debug(
    "mid:",
    bookMid,
    "reference:",
    refPrice,
    "fairValue:",
    STATE.fairValue?.protocolPrice,
  );
  let side = chooseAggressionSide(book, refPrice);
  if (side == null) {
    logger.info("aggression skipped (model selected no trade)", {
      bid: book.bids[0]?.price,
      ask: book.asks[0]?.price,
      reference: refPrice,
      fairValue: STATE.fairValue?.protocolPrice,
    });
    return;
  }
  logger.debug("side:", side);
  logger.debug("CFG.WIPE_LEVELS:", CFG.WIPE_LEVELS);
  logger.debug("asksLen:", book.asks.length, "bidsLen:", book.bids.length);

  if (side === "buy" && book.asks.length < CFG.WIPE_LEVELS) return;
  if (side === "sell" && book.bids.length < CFG.WIPE_LEVELS) return;

  const reqBuy = depthToWipe(book, "buy", CFG.WIPE_LEVELS).qty;
  const reqSell = depthToWipe(book, "sell", CFG.WIPE_LEVELS).qty;
  logger.debug("reqBuy:", reqBuy);
  logger.debug("reqSell:", reqSell);
  let tradeQty = roundToOrderLot((side === "buy" ? reqBuy : reqSell) * (1 + CFG.SLIP_BUFFER));
  logger.debug("tradeQty1:", tradeQty);
  tradeQty = roundToOrderLot(Math.min(tradeQty, CFG.MAX_AGGRESS_QTY));
  tradeQty = capOrderSizeByMargin(side === "buy", tradeQty, refPrice);
  logger.debug("tradeQty2:", tradeQty);

  const feasibleChosen =
    side === "buy" ? canAggressBuy(tradeQty, refPrice) : canAggressSell(tradeQty, refPrice);
  logger.debug("feasibleChosen:", feasibleChosen);

  if (!feasibleChosen) {
    // we had an edge but couldn't trade. See if we can aggress in the other direction, not due to an edge
    const other = side === "buy" ? "sell" : "buy";
    logger.debug("other:", other);
    const otherReq = other === "buy" ? reqBuy : reqSell;
    logger.debug("otherReq:", otherReq);
    let otherQty = roundToOrderLot(Math.min(otherReq * (1 + CFG.SLIP_BUFFER), CFG.MAX_AGGRESS_QTY));
    otherQty = capOrderSizeByMargin(other === "buy", otherQty, refPrice);
    logger.debug("otherQty:", otherQty);

    const feasibleOther =
      other === "buy" ? canAggressBuy(otherQty, refPrice) : canAggressSell(otherQty, refPrice);
    logger.debug("feasibleOther:", feasibleOther);

    if (!feasibleOther) {
      logger.info("aggression skipped (not feasible)", {
        mid: bookMid,
        reference: refPrice,
        chosen: side,
        qty: tradeQty,
        baseBal: STATE.baseBal,
        inv: STATE.invBase,
      });
      return;
    }
    side = other;
    tradeQty = otherQty;
    logger.debug("side:", side);
    logger.debug("tradeQty:", tradeQty);
  }

  logger.debug("TICK_SIZE:", PROTOCOL_TICK_SIZE);
  const aggressivePrice =
    side === "buy"
      ? clamp(
          roundToTick(refPrice + 10 * PROTOCOL_TICK_SIZE, "sell"),
          CFG.HARD_MIN_PRICE,
          CFG.HARD_MAX_PRICE,
        )
      : clamp(
          roundToTick(refPrice - 10 * PROTOCOL_TICK_SIZE, "buy"),
          CFG.HARD_MIN_PRICE,
          CFG.HARD_MAX_PRICE,
        );

  logger.debug(
    "aggressivePrice:",
    aggressivePrice,
    "side:",
    side,
    "qty:",
    tradeQty,
    "mid:",
    bookMid,
    "reference:",
    refPrice,
  );
  const intent = ORDER_INTENTS.getOrCreate({
    kind: "place",
    assetId: CFG.ASSET_ID,
    epoch: STATE.epoch,
    slot: `aggression-${side}`,
    side,
    price: aggressivePrice,
    size: tradeQty,
    timeInForce: TimeInForce.IOC,
  });
  if (!ORDER_INTENTS.canAttempt(intent)) return;
  try {
    ORDER_INTENTS.markAttempted(intent);
    const resp = await apiSendOrder(
      wallet,
      {
        epoch: STATE.epoch,
        side,
        price: aggressivePrice,
        size: tradeQty,
        tif: TimeInForce.IOC,
        nonce: intent.nonce,
      },
      (orderHash) => {
        prepareOwnOrder(intent, orderHash);
      },
    );
    handlePlaceOrderResponse(intent, resp);
    logger.info("aggressed", {
      side,
      qty: tradeQty,
      price: aggressivePrice,
      mid: bookMid,
      reference: refPrice,
    });

    const balance = await apiGetBalance();
    STATE.baseBal = protocolValueToSafeNumber(
      balance.balance - balance.pending,
      "available base balance",
    );
  } catch (e: unknown) {
    if (!handleOrderExpiryError(intent, e)) ORDER_INTENTS.markUnknown(intent);
    logger.warn("aggression error:", errorMessage(e));
  } finally {
    finishIntentSubmission(intent);
  }

  logger.info("========================runAggression:end==========================");
}
