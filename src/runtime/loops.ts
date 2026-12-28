import {
  additionalMargin,
  publishLocalBalance,
  applyBalanceSnapshot,
  confirmedReservations,
  projectedBalance,
} from "./accountBalance.js";
import { RUNTIME_CFG as CFG, RUNTIME_STATE as STATE, getBotContext } from "./context.js";
import { getExternalQuoteBounds, permitsExternalQuote } from "./externalQuoteBounds.js";
import {
  apiCancelOrder,
  apiCancelReplaceOrder,
  apiClaim,
  apiGetBalance,
  apiGetClaimable,
  apiGetAsset,
  apiGetAssetAtEpoch,
  apiGetPending,
  apiGetOrderStatus,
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
  roundDownToOrderLot,
} from "../utils/utils.js";
import {
  hasFreshFairValue,
  hasFreshBook,
  midPrice,
  referencePrice,
  shouldPauseForFairValue,
  shouldPauseForAggression,
  buildTargetLadderPrices,
  constrainMakerLadder,
  LADDER_PRICE_MODEL,
  distributeTotalSizeAcrossLadder,
  chooseAggressionSide,
  depthToWipe,
  canAggressBuy,
  canAggressSell,
  capOrderSizeByMargin,
  availableCollateral,
  calculateCurrentRiskAversion,
  calculateBidAndAsk,
  calculateInventorySkew,
  calculateTotalSizes,
  calculateRemainingEpochSeconds,
  calculateExpiryWidenedSpacing,
  quotePriceMoved,
} from "./strategy.js";
import { Wallet, ZeroHash } from "ethers";
import { markFairValueStale, refreshFairValueFromCachedOracle } from "./fairValue.js";
import type { PendingOrder, AssetEpochCheckResult, BookSnapshot } from "../utils/types.js";
import {
  HttpResponseError,
  TimeInForce,
  type OrderStatusResponse,
} from "@gammaswap/v2-exchange-sdk";
import { makeQuoteSlot, planOrders } from "./orderPlanner.js";
import { canTradeCurrentAsset, isCurrentEpochExpired, isEpochResolved } from "./tradingGuards.js";
import {
  prepareOwnOrder,
  finishIntentSubmission,
  reconcileOwnOrderSnapshot,
  resolveOwnOrderEpoch,
} from "./ownOrders.js";
import { newerEpochObserved, type PrivateStream } from "./marketData.js";
import { FLATTEN_ORDER_SLOT, type IntentOutcome, type TrackedOrderIntent } from "./orderIntent.js";
import { applyPositionSnapshot } from "./inventory.js";
import { retainUnresolvedEpoch, type FlattenState, type SettlingEpoch } from "./state.js";
import { reconcileAssetEpoch } from "./assetLifecycle.js";
import { RUNTIME_ORDER_INTENTS as ORDER_INTENTS } from "./context.js";
import {
  handleCancelReplaceResponse,
  handleCancelResponse,
  handleOrderRejectionError,
  handlePlaceOrderResponse,
} from "./intentResponses.js";
import { RUNTIME_QUOTE_COOLDOWNS as QUOTE_COOLDOWNS } from "./context.js";
import { PROTOCOL_LOT_SIZE, PROTOCOL_TICK_SIZE } from "../utils/protocolPrice.js";
import { Logger } from "../utils/logger.js";
import { measureAsync } from "../utils/timing.js";

const logger = new Logger("loops");
const STALE_QUOTE_RETRY_MS = 1_000;
const FLATTEN_CLOSE_RETRY_MS = 1_000;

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

async function reconcileSettlingEpoch(wallet: Wallet, previous: SettlingEpoch): Promise<void> {
  const state = previous.state;
  const epoch = state.epoch;
  try {
    if (state.resolvedEpoch !== epoch) {
      const asset = await apiGetAssetAtEpoch(epoch);
      if (asset.epoch !== epoch || asset.assetId !== BigInt(CFG.ASSET_ID)) return;
      if (asset.isResolved) resolveOwnOrderEpoch(state);
    }
    if (state.resolvedEpoch === epoch) {
      // The final position covers fills missed immediately before resolution.
      const position = await apiGetPosition(epoch);
      if (!applyPositionSnapshot(position, state)) return;
      if ((await apiGetClaimable(epoch)).claimable > 0n) await apiClaim(wallet, epoch);
      STATE.settlingEpochs.delete(epoch);
      return;
    }
    const acknowledged = ORDER_INTENTS.getOutstanding().filter(
      (i) => i.epoch === epoch && i.status === "accepted",
    );
    const snapshot = await apiGetPending(STATE.account, epoch);
    if (state.resolvedEpoch === epoch) return;
    const applied = reconcileOwnOrderSnapshot(snapshot, acknowledged, state);
    try {
      if (applied && isCurrentEpochExpired(state) && state.pending.size > 0)
        await apiCancelOrder(wallet, epoch, ZeroHash);
    } finally {
      // A gap requires an authoritative position even if the cancel failed or orders were newer.
      if (previous.streamSeq == null && state.resolvedEpoch !== epoch) {
        const position = await apiGetPosition(epoch);
        if (state.resolvedEpoch !== epoch) applyPositionSnapshot(position, state);
      }
    }
  } catch (error) {
    logger.warn(`settlement check failed for epoch ${epoch}:`, errorMessage(error));
  }
}

export async function reconcileSettlingEpochs(wallet: Wallet): Promise<void> {
  await Promise.all(
    Array.from(STATE.settlingEpochs.values(), (previous) =>
      reconcileSettlingEpoch(wallet, previous),
    ),
  );
}

export async function runAssetEpochCheck(
  wallet: Wallet,
  stream?: PrivateStream,
): Promise<AssetEpochCheckResult> {
  logger.info("=============runAssetEpochCheck:start============================");
  const currentAsset = await apiGetAsset();
  const result = await reconcileAssetEpoch(STATE, currentAsset, wallet, {
    getClaimable: async (epoch) => (await apiGetClaimable(epoch)).claimable,
    claim: async (claimWallet, epoch) => apiClaim(claimWallet, epoch),
    retainUnresolvedEpoch: () => retainUnresolvedEpoch(STATE, stream?.seqId ?? null),
    refreshFairValue: () => {
      refreshFairValueFromCachedOracle();
    },
    markResolved: markFairValueStale,
  });
  if (result.resolved) resolveOwnOrderEpoch();
  await reconcileSettlingEpochs(wallet);
  logger.info("asset refreshed:", STATE.asset);
  logger.info("=============runAssetEpochCheck:end============================");
  return result;
}

export async function refreshAccountBalance(): Promise<boolean> {
  try {
    return applyBalanceSnapshot(STATE, await apiGetBalance());
  } catch (error: unknown) {
    logger.warn("account balance refresh failed:", errorMessage(error));
    return false;
  }
}

export async function refreshPrivateState(
  wallet: Wallet,
  stream?: PrivateStream,
): Promise<bigint | null> {
  return measureAsync(
    logger,
    "private-state-refresh",
    {
      assetId: CFG.ASSET_ID,
      epoch: STATE.epoch.toString(),
    },
    () => refreshPrivateStateImpl(wallet, stream),
    (baseline) => ({ snapshotApplied: baseline != null }),
  );
}

async function refreshPrivateStateImpl(
  wallet: Wallet,
  stream?: PrivateStream,
): Promise<bigint | null> {
  const epoch = STATE.epoch;
  logger.info(
    "=============refreshPrivateState:start",
    epoch.toString(),
    "============================",
  );

  try {
    const tracking = STATE.balanceTracking;
    tracking.verified = false;
    const revision = tracking.orderRevision;
    const ready = () =>
      stream != null &&
      streamReady(stream) &&
      Array.from(STATE.settlingEpochs.values()).every((epoch) => epoch.streamSeq != null);
    const outstanding = ORDER_INTENTS.getOutstanding();
    const comparable = ready() && outstanding.length === 0;
    const acknowledged = outstanding.filter((intent) => intent.status === "accepted");
    // Only receipts known before these requests can be reconciled against their snapshots.
    const recovered = outstanding.filter((intent) => intent.recoveryStatus != null);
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

    const stable = comparable && ready() && revision === tracking.orderRevision;
    const pending = stable ? confirmedReservations(STATE) : null;
    const expected =
      tracking.snapshot && balance.txId != null && balance.txId >= tracking.snapshot.txId
        ? projectedBalance(tracking)
        : null;
    const pendingMismatch = pending != null && pending !== balance.pending;
    const totalMismatch = expected != null && expected !== balance.balance;
    if (pendingMismatch || totalMismatch) {
      logger.warn("balance reconciliation difference", {
        txId: balance.txId?.toString(),
        expectedBalance: expected?.toString(),
        exchangeBalance: balance.balance.toString(),
        expectedPending: pending?.toString(),
        exchangePending: balance.pending.toString(),
      });
    }
    const ordersApplied = reconcileOwnOrderSnapshot(pendingResp, acknowledged);
    const balanceApplied = applyBalanceSnapshot(STATE, balance);
    if (position.bookSeqId == null && !isEpochResolved(STATE, epoch)) return null;
    const positionApplied = applyPositionSnapshot(position);
    logger.info("trading state refreshed:", {
      pending: STATE.pending.size,
      baseBal: STATE.baseBal,
      invBase: STATE.invBase,
    });
    if (!balanceApplied || !ordersApplied || !positionApplied || position.bookSeqId == null)
      return null;
    finalizeRecoveredOrderIntents(recovered, pendingResp.seqId);
    tracking.verified =
      stable &&
      balance.txId != null &&
      position.txId != null &&
      balance.txId >= position.txId &&
      !pendingMismatch &&
      !totalMismatch &&
      projectedBalance(tracking) != null &&
      confirmedReservations(STATE) === balance.pending;
    return pendingResp.seqId < position.bookSeqId ? pendingResp.seqId : position.bookSeqId;
  } catch (e: unknown) {
    logger.warn("private state refresh error:", errorMessage(e));
    return null;
  }
}

export async function cancelQuotesForExpiredEpoch(wallet: Wallet): Promise<void> {
  const epoch = STATE.epoch;
  if (!isCurrentEpochExpired(STATE) || isEpochResolved(STATE, epoch)) return;
  try {
    if (
      (await hasPendingOrders(epoch)) &&
      STATE.epoch === epoch &&
      !isEpochResolved(STATE, epoch)
    ) {
      await apiCancelOrder(wallet, epoch, ZeroHash);
    }
  } catch (error: unknown) {
    logger.warn("expired-epoch cancellation failed:", errorMessage(error));
  }
}

/** Recheck for resting quotes while pricing stays stale. */
export async function cancelQuotesWhileStale(wallet: Wallet): Promise<void> {
  const epoch = STATE.epoch;
  if (isEpochResolved(STATE, epoch)) return;
  const previous = STATE.staleQuoteCheck;
  if (previous?.epoch === epoch && nowMs() < previous.nextCheckAt) return;

  const check = { epoch, nextCheckAt: Infinity };
  STATE.staleQuoteCheck = check;
  try {
    if (!(await hasPendingOrders(epoch))) return;
    if (STATE.epoch !== epoch || isEpochResolved(STATE, epoch)) return;
    await apiCancelOrder(wallet, epoch, ZeroHash);
    logger.warn("reference price stale: cancelled resting quotes", { epoch: epoch.toString() });
  } catch (error: unknown) {
    logger.warn("stale quote check or cancellation failed:", errorMessage(error));
  } finally {
    check.nextCheckAt = nowMs() + STALE_QUOTE_RETRY_MS;
  }
}

function currentExternalBounds(now = nowMs()) {
  return getExternalQuoteBounds(getBotContext().externalQuoteFilter, STATE.externalTopOfBook, now);
}

function violatingExternalOrderIds(): string[] {
  const bounds = currentExternalBounds();
  if (!bounds) return [];
  return Array.from(STATE.pending.values())
    .filter(
      (order) =>
        order.epoch === STATE.epoch && !permitsExternalQuote(bounds, order.side, order.price),
    )
    .map((order) => order.id);
}

function queueQuoteCancellations(orderIds: readonly string[], epoch: bigint): Set<string> {
  const replacingTargets = new Set(
    ORDER_INTENTS.getOutstanding("cancel-replace").flatMap((intent) =>
      intent.kind === "cancel-replace" && intent.epoch === epoch ? [intent.targetOrderHash] : [],
    ),
  );
  for (const orderHash of orderIds) {
    if (replacingTargets.has(orderHash)) continue;
    ORDER_INTENTS.getOrCreate({
      kind: "cancel",
      assetId: CFG.ASSET_ID,
      epoch,
      slot: orderHash,
      targetOrderHash: orderHash,
    });
  }
  return replacingTargets;
}

export async function cancelViolatingExternalQuotes(
  wallet: Wallet,
  stream?: PrivateStream,
): Promise<void> {
  if (CFG.IS_TAKER || !canTradeCurrentAsset(STATE)) return;
  const violations = violatingExternalOrderIds();
  if (violations.length === 0) return;
  queueQuoteCancellations(violations, STATE.epoch);
  // A disconnected private stream cannot confirm cancellations. Use the existing REST view.
  await reconcileOrderIntents(wallet, streamReady(stream) ? stream : undefined);
}

function calculateMakerQuotePrices(book: BookSnapshot) {
  const ownOrderIds = new Set(STATE.pending.keys());
  const bookMid = midPrice(book, ownOrderIds);
  const refPrice = referencePrice(book, ownOrderIds);
  const asset = STATE.asset!;
  const timestampMs = nowMs();
  const gamma = calculateCurrentRiskAversion(asset, timestampMs);
  const inventorySkew = calculateInventorySkew(gamma, STATE.invBase, refPrice);
  const calculatedBidAsk = calculateBidAndAsk(refPrice, inventorySkew, CFG.LOGIT_HALF_SPREAD);
  const calculatedMid = (calculatedBidAsk.bid + calculatedBidAsk.ask) / 2;
  const model =
    CFG.LADDER_PRICE_MODEL === LADDER_PRICE_MODEL.GROWTH_SPACE
      ? LADDER_PRICE_MODEL.GROWTH_SPACE
      : LADDER_PRICE_MODEL.EQUIDISTANT;
  let nearSpacing = CFG.LEVEL_SPACING_NEAR;
  if (model === LADDER_PRICE_MODEL.GROWTH_SPACE) {
    const overrideTicks = STATE.ladderNearTicksOverride;
    const fairValue = STATE.fairValue;
    if (overrideTicks !== null) {
      nearSpacing = overrideTicks * PROTOCOL_TICK_SIZE;
    } else if (CFG.QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS > 0 && fairValue && hasFreshFairValue()) {
      nearSpacing = calculateExpiryWidenedSpacing(
        calculateRemainingEpochSeconds(asset, timestampMs).remainingSeconds,
        fairValue.probability,
      );
    }
  }
  const targets = buildTargetLadderPrices(
    book,
    refPrice,
    calculatedBidAsk.bid,
    calculatedBidAsk.ask,
    model,
    ownOrderIds,
    nearSpacing,
  );
  const externalBounds = currentExternalBounds(timestampMs);
  const calculatedTargets = constrainMakerLadder(targets, book, externalBounds);

  return {
    bookMid,
    refPrice,
    gamma,
    inventorySkew,
    calculatedBidAsk,
    calculatedMid,
    calculatedTargets,
    externalBounds,
    repriceOutward: nearSpacing > CFG.LEVEL_SPACING_NEAR,
  };
}

function quotePricesMoved(
  previous: readonly number[],
  current: readonly number[],
  side: "buy" | "sell",
  repriceOutward: boolean,
): boolean {
  return (
    previous.length !== current.length ||
    previous.some((price, index) => quotePriceMoved(price, current[index], side, repriceOutward))
  );
}

async function submitQuoteGroup<T>(
  phase: "replacements" | "cancellations" | "placements",
  instructions: readonly T[],
  submit: (instruction: T) => Promise<void>,
): Promise<void> {
  if (instructions.length === 0) return;

  const results = await measureAsync(
    logger,
    "quote-submission-group",
    {
      assetId: CFG.ASSET_ID,
      epoch: STATE.epoch.toString(),
      phase,
      candidates: instructions.length,
    },
    () => Promise.allSettled(instructions.map(submit)),
    (settled) => ({
      rejectedTasks: settled.filter((result) => result.status === "rejected").length,
    }),
  );

  for (const result of results) {
    if (result.status === "rejected") {
      throw result.reason instanceof Error ? result.reason : new Error(errorMessage(result.reason));
    }
  }
}

function streamReady(stream?: PrivateStream): boolean {
  return !stream || (!stream.disconnected && stream.seqId != null && !newerEpochObserved(stream));
}

class LocalSubmissionSkipped extends Error {}

function assertNormalTradingAllowed(): void {
  if (STATE.flatten !== null) throw new LocalSubmissionSkipped("flatten mode is active");
}

function assertExternalQuoteAllowed(side: PendingOrder["side"], price: number): void {
  if (!permitsExternalQuote(currentExternalBounds(), side, price)) {
    throw new LocalSubmissionSkipped("quote violates external top-of-book bounds");
  }
}

function prepareFundedOrder(intent: TrackedOrderIntent, hash: string, usingLocal: boolean): void {
  if (intent.kind === "cancel") return;
  if (
    STATE.balanceTracking.requiredTxId > 0n ||
    (usingLocal && !publishLocalBalance(STATE, ORDER_INTENTS.getOutstanding()))
  ) {
    throw new LocalSubmissionSkipped("waiting for verified collateral");
  }
  const existing = STATE.ownOrders.orders.get(hash);
  if (usingLocal && existing && existing.status !== "submitted")
    throw new LocalSubmissionSkipped("order already observed");
  if (usingLocal && !existing) {
    const target =
      intent.kind === "cancel-replace" ? STATE.pending.get(intent.targetOrderHash) : undefined;
    if (additionalMargin(intent, target) > BigInt(STATE.baseBal)) {
      throw new LocalSubmissionSkipped("insufficient available collateral");
    }
  }
  prepareOwnOrder(intent, hash);
  if (usingLocal) publishLocalBalance(STATE, ORDER_INTENTS.getOutstanding());
}

function canContinueWhileCancelling(usingLocal: boolean, stream?: PrivateStream): boolean {
  return (
    usingLocal &&
    stream != null &&
    streamReady(stream) &&
    STATE.balanceTracking.verified &&
    STATE.balanceTracking.requiredTxId === 0n &&
    Array.from(STATE.settlingEpochs.values()).every((epoch) => epoch.streamSeq != null) &&
    !ORDER_INTENTS.getOutstanding().some(
      (intent) =>
        intent.assetId === CFG.ASSET_ID &&
        intent.epoch === STATE.epoch &&
        intent.status === "unknown",
    ) &&
    publishLocalBalance(STATE, ORDER_INTENTS.getOutstanding())
  );
}

function canPlaceWhileCancelling(intent: TrackedOrderIntent): boolean {
  if (intent.kind !== "place" || !STATE.asset) return false;

  const orders = new Map(STATE.pending);
  for (const [id, tracked] of STATE.ownOrders.orders) {
    if (tracked.order.epoch === STATE.epoch && tracked.status === "submitted") {
      orders.set(id, tracked.order);
    }
  }

  if (
    Array.from(orders.values()).some(
      (order) => order.side === intent.side && order.price === intent.price,
    )
  ) {
    return false;
  }
  if (
    ORDER_INTENTS.getOutstanding().some(
      (other) =>
        other !== intent &&
        other.assetId === intent.assetId &&
        other.epoch === intent.epoch &&
        other.kind !== "cancel" &&
        other.slot === intent.slot,
    )
  ) {
    return false;
  }

  const { bidSize, askSize } = calculateTotalSizes(STATE.asset);
  const allowedSize = intent.side === "buy" ? bidSize : askSize;
  let committedSize = 0n;
  for (const order of orders.values()) {
    if (order.side === intent.side) committedSize += BigInt(order.size);
  }
  return (
    committedSize + BigInt(intent.size) <= BigInt(allowedSize) &&
    additionalMargin(intent) <= BigInt(Math.floor(availableCollateral()))
  );
}

function handleLocalSkip(intent: TrackedOrderIntent, error: unknown): boolean {
  if (!(error instanceof LocalSubmissionSkipped)) return false;
  if (intent.expectedOrderHash) ORDER_INTENTS.markUnknown(intent);
  else ORDER_INTENTS.markUnfulfillable(intent);
  return true;
}

export async function runQuoteMaintenance(
  wallet: Wallet,
  stream?: PrivateStream,
): Promise<"reprice" | "paused" | void> {
  if (CFG.IS_TAKER) {
    logger.debug("quote maintenance skipped: bot is configured as taker");
    return;
  }
  if (STATE.flatten !== null || STATE.sharpMovePause?.epoch === STATE.epoch) return "paused";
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

  if (!streamReady(stream)) return "paused";
  await reconcileQuoteIntents(wallet, stream);
  if (STATE.flatten !== null || !streamReady(stream) || book.epoch !== STATE.epoch) return "paused";

  if (!canTradeCurrentAsset(STATE)) return;
  if (shouldPauseForFairValue(book)) return "paused";
  STATE.staleQuoteCheck = null;

  const usingLocal = STATE.balanceTracking.verified;
  if (
    STATE.balanceTracking.requiredTxId > 0n ||
    (usingLocal && !publishLocalBalance(STATE, ORDER_INTENTS.getOutstanding()))
  )
    return "paused";
  const batchEpoch = STATE.epoch;
  const batchInventory = STATE.invBase;
  const batchLadderSpacingRevision = STATE.ladderSpacingRevision;
  const spacingChangePending = batchLadderSpacingRevision !== STATE.reconciledLadderSpacingRevision;
  const repriceTicks = spacingChangePending ? 1 : undefined;
  const {
    bookMid,
    refPrice,
    gamma,
    inventorySkew,
    calculatedBidAsk,
    calculatedMid,
    calculatedTargets,
    externalBounds,
    repriceOutward,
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
  } = planOrders(
    pendingBids,
    targetBidPrices,
    bidSizes,
    "buy",
    undefined,
    repriceOutward,
    repriceTicks,
    externalBounds,
  );
  const {
    cancelReplaces: sellCancelReplaces,
    cancels: sellCancels,
    newOrders: sellNewOrders,
  } = planOrders(
    pendingSells,
    targetAskPrices,
    askSizes,
    "sell",
    undefined,
    repriceOutward,
    repriceTicks,
    externalBounds,
  );

  const ladderSpacingChanged = () => STATE.ladderSpacingRevision !== batchLadderSpacingRevision;
  const checkBatch = (): "current" | "reprice" | "paused" => {
    const currentBook = STATE.book;
    if (
      STATE.flatten !== null ||
      STATE.sharpMovePause?.epoch === batchEpoch ||
      !streamReady(stream) ||
      !currentBook ||
      !canTradeCurrentAsset(STATE) ||
      STATE.epoch !== batchEpoch ||
      shouldPauseForFairValue(currentBook)
    ) {
      return "paused";
    }

    if (ladderSpacingChanged() || STATE.invBase !== batchInventory) return "reprice";
    const latest = calculateMakerQuotePrices(currentBook);
    if (
      externalBounds?.maxBid !== latest.externalBounds?.maxBid ||
      externalBounds?.minAsk !== latest.externalBounds?.minAsk ||
      quotePricesMoved(
        targetBidPrices,
        latest.calculatedTargets.bids,
        "buy",
        latest.repriceOutward,
      ) ||
      quotePricesMoved(
        targetAskPrices,
        latest.calculatedTargets.asks,
        "sell",
        latest.repriceOutward,
      )
    ) {
      return "reprice";
    }

    return "current";
  };

  const cancelReplaces = buyCancelReplaces.concat(sellCancelReplaces);
  const beforeReplacements = checkBatch();
  if (beforeReplacements !== "current") return beforeReplacements;

  STATE.makerQuoteReference =
    hasFreshFairValue() && STATE.fairValue
      ? { epoch: batchEpoch, price: STATE.fairValue.protocolPrice }
      : null;

  await submitQuoteGroup("replacements", cancelReplaces, async (instr) => {
    const quoteSlot = instr.quoteSlot ?? makeQuoteSlot(instr.side, instr.price);
    if (QUOTE_COOLDOWNS.isCoolingDown({ assetId: CFG.ASSET_ID, epoch: batchEpoch, quoteSlot })) {
      return;
    }
    const conflicts = ORDER_INTENTS.getOutstanding().some(
      (intent) =>
        intent.epoch === batchEpoch &&
        ((intent.kind === "cancel" && intent.targetOrderHash === instr.cancelId) ||
          (intent.kind !== "cancel" &&
            intent.slot === quoteSlot &&
            (intent.kind === "place" || intent.targetOrderHash !== instr.cancelId))),
    );
    if (conflicts) return;
    const existingReplacement = ORDER_INTENTS.getOutstanding("cancel-replace").find(
      (intent) =>
        intent.kind === "cancel-replace" &&
        intent.epoch === batchEpoch &&
        intent.targetOrderHash === instr.cancelId,
    );
    if (existingReplacement && existingReplacement.status !== "unknown") {
      return;
    }
    const observedReplacement =
      existingReplacement?.expectedOrderHash &&
      STATE.ownOrders.orders.get(existingReplacement.expectedOrderHash);
    if (observedReplacement && observedReplacement.status !== "submitted") return;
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
        (replacementHash, requestHash) => {
          assertNormalTradingAllowed();
          assertExternalQuoteAllowed(instr.side, instr.price);
          if (ladderSpacingChanged()) throw new LocalSubmissionSkipped("ladder spacing changed");
          prepareFundedOrder(intent, replacementHash, usingLocal);
          intent.requestHash = requestHash;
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
      if (handleLocalSkip(intent, e)) return;
      if (!handleOrderRejectionError(intent, e)) {
        ORDER_INTENTS.markUnknown(intent);
      }
      logger.warn(
        `failed cancel replace cancelId: ${instr.cancelId}, price: ${instr.price}, ` +
          `size: ${instr.size}, side: ${instr.side}, error:`,
        errorMessage(e),
        e instanceof HttpResponseError ? { status: e.status, response: e.data } : undefined,
      );
    } finally {
      finishIntentSubmission(intent);
    }
  });

  const afterReplacements = checkBatch();
  if (afterReplacements !== "current") return afterReplacements;

  // If replacement was skipped or rejected, retire the violating resting quote directly.
  const cancels = [...new Set([...buyCancels, ...sellCancels, ...violatingExternalOrderIds()])];
  const replacingTargets = queueQuoteCancellations(cancels, batchEpoch);

  const cancellationsReady = await reconcileOrderIntents(wallet, stream);
  const afterCancellations = checkBatch();
  if (afterCancellations !== "current") return afterCancellations;

  const cancellationsBlocking =
    !cancellationsReady || cancels.some((id) => replacingTargets.has(id) && STATE.pending.has(id));
  if (cancellationsBlocking && !canContinueWhileCancelling(usingLocal, stream)) {
    logger.warn("quote maintenance paused: unresolved cancellations require verified state");
    return;
  }

  const newOrders = buyNewOrders.concat(sellNewOrders);
  const occupiedSlots = new Set(
    Array.from(STATE.pending.values(), (order) => makeQuoteSlot(order.side, order.price)),
  );
  await submitQuoteGroup("placements", newOrders, async (instr) => {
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
    if (
      occupiedSlots.has(slot) ||
      ORDER_INTENTS.getOutstanding("cancel-replace").some(
        (intent) => intent.epoch === batchEpoch && intent.slot === slot,
      )
    )
      return;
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
          assertNormalTradingAllowed();
          assertExternalQuoteAllowed(intent.side, intent.price);
          if (ladderSpacingChanged()) throw new LocalSubmissionSkipped("ladder spacing changed");
          if (
            cancellationsBlocking &&
            (checkBatch() !== "current" ||
              !canContinueWhileCancelling(usingLocal, stream) ||
              !canPlaceWhileCancelling(intent))
          ) {
            throw new LocalSubmissionSkipped(
              "quote conflicts with pending cancellations or exceeds available capacity",
            );
          }
          prepareFundedOrder(intent, orderHash, usingLocal);
          intent.requestHash = orderHash;
        },
      );
      handlePlaceOrderResponse(intent, response);
      logger.info("placed order", { price: instr.price, size: instr.size, side: instr.side });
    } catch (e: unknown) {
      if (handleLocalSkip(intent, e)) return;
      if (!handleOrderRejectionError(intent, e)) {
        ORDER_INTENTS.markUnknown(intent);
      }
      logger.warn(
        `failed to place order price: ${instr.price}, size: ${instr.size}, side: ${instr.side}, error:`,
        errorMessage(e),
        e instanceof HttpResponseError ? { status: e.status, response: e.data } : undefined,
      );
    } finally {
      finishIntentSubmission(intent);
    }
  });

  const afterPlacements = checkBatch();
  if (afterPlacements !== "current") return afterPlacements;

  // Keep the one-tick threshold while older orders may still be resting or in flight.
  if (
    spacingChangePending &&
    cancelReplaces.length === 0 &&
    cancels.length === 0 &&
    !ORDER_INTENTS.getOutstanding().some(
      (intent) => intent.epoch === batchEpoch && intent.kind !== "cancel",
    )
  ) {
    STATE.reconciledLadderSpacingRevision = batchLadderSpacingRevision;
  }

  logger.info(
    "=============runQuoteMaintenance:end",
    new Date().toUTCString(),
    "============================",
  );
}

/** Current-epoch callers with a synchronized stream read the live map, including across POST awaits. */
async function pendingViews(wallet: Wallet, intents: TrackedOrderIntent[], stream?: PrivateStream) {
  const views = new Map<bigint, Pick<Set<string>, "has">>();
  for (const epoch of new Set(intents.map((intent) => intent.epoch))) {
    if (stream && epoch === STATE.epoch) {
      if (streamReady(stream)) views.set(epoch, STATE.pending);
      continue;
    }
    try {
      const snapshot = await apiGetPending(wallet.address, epoch);
      views.set(epoch, new Set([...snapshot.buys, ...snapshot.sells].map((order) => order.id)));
    } catch (error) {
      logger.warn(`unable to reconcile pending orders for epoch ${epoch}:`, errorMessage(error));
    }
  }
  return views;
}

/** Apply saved receipts only after all private snapshots have been accepted. */
function finalizeRecoveredOrderIntents(intents: TrackedOrderIntent[], seqId: bigint): void {
  for (const intent of intents) {
    const result = intent.recoveryStatus;
    if (
      !result ||
      intent.status !== "unknown" ||
      intent.epoch !== STATE.epoch ||
      !ORDER_INTENTS.awaitsConfirmation(intent)
    )
      continue;
    const replacementPresent =
      intent.expectedOrderHash != null && STATE.pending.has(intent.expectedOrderHash);
    const targetPresent = intent.kind !== "place" && STATE.pending.has(intent.targetOrderHash);
    const order = intent.kind === "place" ? result.order : result.replacementOrder;
    if (
      replacementPresent &&
      order &&
      ["filled", "cancelled", "expired", "rejected"].includes(order.status)
    )
      continue;
    let outcome: IntentOutcome;
    if (intent.kind === "place") {
      if (result.outcome === "accepted") outcome = "order-accepted";
      else if (result.outcome === "rejected" && !replacementPresent) outcome = "order-rejected";
      else continue;
    } else if (intent.kind === "cancel") {
      if (result.outcome === "cancelled" && !targetPresent) outcome = "cancel-succeeded";
      else if (result.outcome === "cancel-failed") outcome = "cancel-failed";
      else continue;
    } else {
      if (result.outcome === "replaced" && !targetPresent) outcome = "cancel-replace-succeeded";
      else if (
        result.outcome === "cancelled-replacement-rejected" &&
        !targetPresent &&
        !replacementPresent
      )
        outcome = "cancel-succeeded-replacement-failed";
      else if (result.outcome === "cancel-replace-failed" && !replacementPresent)
        outcome = "replacement-failed";
      else continue;
    }

    if (outcome === "order-rejected") {
      handlePlaceOrderResponse(intent, { data: { status: "REJECTED", reason: result.reason } });
    } else if (
      outcome === "replacement-failed" ||
      outcome === "cancel-succeeded-replacement-failed"
    ) {
      handleCancelReplaceResponse(intent, {
        data: {
          status:
            outcome === "replacement-failed"
              ? "REPLACEMENT_FAILED"
              : "CANCEL_COMMITTED_REPLACEMENT_FAILED",
          reason: result.reason,
        },
      });
    } else ORDER_INTENTS.markCompleted(intent, outcome);

    finishIntentSubmission(intent);
    const tracked =
      intent.expectedOrderHash && STATE.ownOrders.orders.get(intent.expectedOrderHash);
    if (tracked && tracked.status === "submitted" && !replacementPresent) {
      // The completed request predates the snapshot: this order is no longer resting.
      tracked.status = "closed";
      tracked.order = { ...tracked.order, size: 0 };
      tracked.seqId = seqId;
      STATE.balanceTracking.orderRevision++;
    }
  }
}

function isTerminalFlattenReceipt(
  status: OrderStatusResponse,
  expectedHash: string | null,
): boolean {
  if (status.outcome === "rejected") return true;
  const order = status.order;
  return (
    status.outcome === "accepted" &&
    order != null &&
    order.hash.toLowerCase() === expectedHash?.toLowerCase() &&
    (["filled", "cancelled", "expired", "rejected"].includes(order.status) ||
      (order.status === "partially-filled" && order.remainingSize === 0n))
  );
}

/** Save definitive request results; account reconciliation applies them separately. */
export async function recoverUnknownOrderIntents(): Promise<boolean> {
  const intents = ORDER_INTENTS.getOutstanding().filter((intent) => intent.status === "unknown");
  await Promise.all(
    intents.map(async (intent) => {
      if (intent.recoveryStatus || nowMs() < intent.nextRecoveryAt) return;
      const hash =
        intent.requestHash ?? (intent.kind === "place" ? intent.expectedOrderHash : null);
      if (!hash) return;
      intent.nextRecoveryAt = nowMs() + 1_000;
      try {
        const status = await apiGetOrderStatus(hash);
        // The stream may have confirmed or completed this intent during the request.
        if (intent.status !== "unknown" || !ORDER_INTENTS.awaitsConfirmation(intent)) return;
        const kind =
          intent.kind === "place"
            ? "placement"
            : intent.kind === "cancel"
              ? "cancellation"
              : "cancel-replace";
        if (
          status.processingStatus === "completed" &&
          status.kind === kind &&
          status.outcome != null &&
          (intent.slot !== FLATTEN_ORDER_SLOT ||
            isTerminalFlattenReceipt(status, intent.expectedOrderHash))
        ) {
          intent.recoveryStatus = status;
        }
      } catch (error) {
        logger.warn(`unable to recover order request ${hash}:`, errorMessage(error));
      } finally {
        intent.nextRecoveryAt = nowMs() + 1_000;
      }
    }),
  );
  return intents.some(
    (intent) =>
      intent.status === "unknown" &&
      ORDER_INTENTS.awaitsConfirmation(intent) &&
      intent.recoveryStatus != null,
  );
}

export async function reconcileOrderIntents(
  wallet: Wallet,
  stream?: PrivateStream,
): Promise<boolean> {
  const cancellations = ORDER_INTENTS.getOutstanding("cancel").filter(
    (intent) => !STATE.settlingEpochs.has(intent.epoch),
  );
  if (cancellations.length === 0) return true;
  const epoch = STATE.epoch;
  const views = await pendingViews(wallet, cancellations, stream);
  if (
    !streamReady(stream) ||
    STATE.epoch !== epoch ||
    cancellations.some((i) => !views.has(i.epoch))
  )
    return false;

  const remoteAttempts = new Set<bigint>();
  await submitQuoteGroup("cancellations", cancellations, async (intent) => {
    if (intent.kind !== "cancel") return;
    if (!views.get(intent.epoch)!.has(intent.targetOrderHash)) {
      ORDER_INTENTS.markCompleted(intent);
      return;
    }
    if (!ORDER_INTENTS.canAttempt(intent)) return;
    if (!stream || intent.epoch !== epoch) remoteAttempts.add(intent.epoch);
    ORDER_INTENTS.markAttempted(intent);
    try {
      const response = await apiCancelOrder(
        wallet,
        intent.epoch,
        intent.targetOrderHash,
        intent.nonce,
        (requestHash) => {
          intent.requestHash = requestHash;
        },
      );
      handleCancelResponse(intent, response);
      logger.info("cancellation submitted", {
        id: intent.targetOrderHash,
        attempt: intent.attempts,
      });
    } catch (error) {
      ORDER_INTENTS.markUnknown(intent);
      logger.warn(
        `failed to cancel id: ${intent.targetOrderHash}, error:`,
        errorMessage(error),
        error instanceof HttpResponseError
          ? { status: error.status, response: error.data }
          : undefined,
      );
    }
  });

  // Re-read only remote epochs that received a POST. The current epoch's map is live.
  const remote = cancellations.filter((intent) => remoteAttempts.has(intent.epoch));
  const verified = remote.length ? await pendingViews(wallet, remote) : views;
  if (!streamReady(stream) || STATE.epoch !== epoch) return false;
  let ready = true;
  for (const intent of cancellations) {
    if (intent.kind !== "cancel") continue;
    const pending = (remoteAttempts.has(intent.epoch) ? verified : views).get(intent.epoch);
    if (pending?.has(intent.targetOrderHash) === false) ORDER_INTENTS.markCompleted(intent);
    else ready = false;
  }
  return ready;
}

/** Current-epoch intents are settled by the stream and its sequence-aware recovery snapshot. */
async function reconcileQuoteIntents(wallet: Wallet, stream?: PrivateStream): Promise<void> {
  const intents = ORDER_INTENTS.getOutstanding().filter(
    (intent) =>
      intent.kind !== "cancel" &&
      intent.timeInForce !== TimeInForce.IOC &&
      !STATE.settlingEpochs.has(intent.epoch) &&
      (!stream || intent.epoch !== STATE.epoch),
  );
  if (!intents.length) return;
  const views = await pendingViews(wallet, intents);
  for (const intent of intents) {
    const view = views.get(intent.epoch);
    if (!view) continue;
    if (intent.kind === "place") {
      const hash = intent.expectedOrderHash ?? intent.requestHash;
      if (hash && view.has(hash)) ORDER_INTENTS.markCompleted(intent);
    } else if (
      intent.kind === "cancel-replace" &&
      !view.has(intent.targetOrderHash) &&
      intent.expectedOrderHash &&
      view.has(intent.expectedOrderHash)
    ) {
      ORDER_INTENTS.markCompleted(intent);
    }
  }
}

export function flattenReconciliationBlocker(
  epoch: bigint,
  submitting?: TrackedOrderIntent,
): string | undefined {
  if (STATE.pending.size > 0) return "Waiting for resting orders to clear";
  if (
    ORDER_INTENTS.getOutstanding().some(
      (intent) => intent.epoch === epoch && intent !== submitting,
    ) ||
    Array.from(STATE.ownOrders.orders.values()).some(
      (order) => order.submissionPending || order.status === "submitted" || order.status === "open",
    )
  )
    return "Waiting for outstanding order submissions to reconcile";

  const inventory = STATE.inventorySeq;
  const orderSequence = STATE.ownOrders.seqId;
  if (
    STATE.balanceTracking.requiredTxId > 0n ||
    inventory?.epoch !== epoch ||
    STATE.ownOrders.epoch !== epoch ||
    orderSequence == null ||
    inventory.seqId < orderSequence
  )
    return "Waiting for a position snapshot that covers the order updates";
}

function flattenExecutableDepth(book: BookSnapshot, flatten: FlattenState): number {
  const isBuy = flatten.side === "buy";
  const levels = isBuy ? book.asks : book.bids;
  const account = STATE.account.toLowerCase();
  let depth = 0;
  for (const level of levels) {
    if (isBuy ? level.price > flatten.limitPrice : level.price < flatten.limitPrice) break;
    const ownSize = level.orders.reduce(
      (total, order) => (order.account.toLowerCase() === account ? total + order.size : total),
      0,
    );
    depth += Math.max(0, level.size - ownSize);
  }
  return depth;
}

export async function runFlattenClose(
  wallet: Wallet,
  flatten: FlattenState,
  stream: PrivateStream,
  signal?: AbortSignal,
): Promise<void> {
  if (STATE.flatten !== flatten || flatten.phase !== "closing" || signal?.aborted) return;
  if (
    flatten.epoch !== STATE.epoch ||
    !canTradeCurrentAsset(STATE) ||
    STATE.aggressionBlockedEpoch === flatten.epoch
  ) {
    flatten.phase = "blocked";
    flatten.reason = "The flatten epoch is no longer tradable for IOC orders";
    return;
  }

  flatten.nextAttemptAt = nowMs() + FLATTEN_CLOSE_RETRY_MS;
  const blocker = flattenReconciliationBlocker(flatten.epoch);
  if (blocker || !streamReady(stream)) {
    flatten.phase = "draining";
    flatten.reason = blocker ?? "Waiting for the order stream to synchronize";
    return;
  }

  const inventory = STATE.invBase;
  if (inventory === 0) {
    flatten.phase = "flat";
    delete flatten.reason;
    return;
  }

  const side = inventory > 0 ? "sell" : "buy";
  const price = flatten.limitPrice;
  if (side !== flatten.side) {
    flatten.phase = "blocked";
    flatten.reason = "The configured price limit is for the other side";
    return;
  }
  if (price < CFG.HARD_MIN_PRICE || price > CFG.HARD_MAX_PRICE) {
    flatten.phase = "blocked";
    flatten.reason = "The closing price limit is outside the configured price bounds";
    return;
  }
  const book = STATE.book;
  if (!book || book.epoch !== flatten.epoch || !hasFreshBook(book)) {
    flatten.reason = "Waiting for a fresh order book";
    return;
  }

  const sizeLimit = roundDownToOrderLot(
    Math.min(Math.abs(inventory), flatten.maxSize, CFG.MAX_AGGRESS_QTY),
  );
  if (sizeLimit < PROTOCOL_LOT_SIZE) {
    flatten.phase = "blocked";
    flatten.reason = "The remaining position or closing size limit is below one order lot";
    return;
  }
  const executableSize = Math.min(sizeLimit, flattenExecutableDepth(book, flatten));
  if (executableSize < PROTOCOL_LOT_SIZE) {
    flatten.reason = "Waiting for liquidity within the closing price limit";
    return;
  }
  const size = capOrderSizeByMargin(side === "buy", executableSize, price);
  if (size < PROTOCOL_LOT_SIZE) {
    flatten.reason = "Waiting for enough collateral to close one order lot";
    return;
  }

  const intent = ORDER_INTENTS.getOrCreate({
    kind: "place",
    assetId: CFG.ASSET_ID,
    epoch: flatten.epoch,
    slot: FLATTEN_ORDER_SLOT,
    side,
    price,
    size,
    timeInForce: TimeInForce.IOC,
  });
  const usingLocal = STATE.balanceTracking.verified;
  try {
    ORDER_INTENTS.markAttempted(intent);
    const response = await apiSendOrder(
      wallet,
      { epoch: flatten.epoch, side, price, size, tif: TimeInForce.IOC, nonce: intent.nonce },
      (hash) => {
        if (
          STATE.flatten !== flatten ||
          flatten.phase !== "closing" ||
          STATE.epoch !== flatten.epoch ||
          !canTradeCurrentAsset(STATE) ||
          signal?.aborted ||
          !streamReady(stream) ||
          STATE.book !== book ||
          !hasFreshBook(book) ||
          STATE.invBase !== inventory ||
          flattenReconciliationBlocker(flatten.epoch, intent)
        )
          throw new LocalSubmissionSkipped("flatten state changed before submission");
        prepareFundedOrder(intent, hash, usingLocal);
        intent.requestHash = hash;
      },
    );
    handlePlaceOrderResponse(intent, response);
  } catch (error: unknown) {
    if (handleLocalSkip(intent, error)) return;
    if (!handleOrderRejectionError(intent, error)) {
      if (intent.expectedOrderHash) ORDER_INTENTS.markUnknown(intent);
      else ORDER_INTENTS.markUnfulfillable(intent);
    }
    logger.warn("flatten close order failed", errorMessage(error));
  } finally {
    finishIntentSubmission(intent);
    if (STATE.flatten === flatten) {
      flatten.phase = "draining";
      flatten.reason = "Reconciling the close attempt and current position";
    }
  }
}

export async function runAggression(wallet: Wallet) {
  if (STATE.flatten !== null) return;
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

  const usingLocal = STATE.balanceTracking.verified;
  if (
    STATE.balanceTracking.requiredTxId > 0n ||
    (usingLocal && !publishLocalBalance(STATE, ORDER_INTENTS.getOutstanding()))
  )
    return;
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
        assertNormalTradingAllowed();
        prepareFundedOrder(intent, orderHash, usingLocal);
        intent.requestHash = orderHash;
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
    applyBalanceSnapshot(STATE, balance);
  } catch (e: unknown) {
    if (handleLocalSkip(intent, e)) return;
    if (!handleOrderRejectionError(intent, e)) ORDER_INTENTS.markUnknown(intent);
    logger.warn(
      "aggression error:",
      errorMessage(e),
      e instanceof HttpResponseError ? { status: e.status, response: e.data } : undefined,
    );
  } finally {
    finishIntentSubmission(intent);
  }

  logger.info("========================runAggression:end==========================");
}
