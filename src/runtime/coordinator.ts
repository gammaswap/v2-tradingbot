import { publishLocalBalance } from "./accountBalance.js";
import type { Wallet } from "ethers";
import {
  RUNTIME_CFG as CFG,
  RUNTIME_STATE as STATE,
  RUNTIME_ORDER_INTENTS as INTENTS,
  getBotContext,
  runWithBotContext,
  type BotContext,
} from "./context.js";
import {
  cancelQuotesForExpiredEpoch,
  cancelQuotesWhileStale,
  cancelViolatingExternalQuotes,
  flattenReconciliationBlocker,
  reconcileOrderIntents,
  reconcileSettlingEpochs,
  recoverUnknownOrderIntents,
  refreshAccountBalance,
  refreshPrivateState,
  runAggression,
  runAssetEpochCheck,
  runFlattenClose,
  runQuoteMaintenance,
} from "./loops.js";
import { RuntimeEventQueue, type RuntimeEvent } from "./events.js";
import { ExternalTopOfBookSubscription } from "./externalTopOfBook.js";
import {
  newerEpochObserved,
  recoverPrivateStream,
  resyncBook,
  runMarketDataLoop,
  type PrivateStream,
} from "./marketData.js";
import { hasFreshFairValue, LADDER_PRICE_MODEL, shouldPauseForFairValue } from "./strategy.js";
import { canTradeCurrentAsset, isCurrentEpochExpired, isEpochResolved } from "./tradingGuards.js";
import {
  closeOrderBook,
  createLocalOrderBookState,
  type LocalOrderBookState,
} from "./orderbookReducer.js";
import { errorMessage, jitter, nowMs } from "../utils/utils.js";
import type { FlattenState, SharpMovePause } from "./state.js";
import { Logger } from "../utils/logger.js";

const logger = new Logger("coordinator");

const EPOCH_CHECK_MS = 1_000;
const SHARP_MOVE_VERIFICATION_RETRY_MS = 5_000;
const FLATTEN_DRAIN_RETRY_MS = 1_000;

function nextExpiryWidenQuoteAt(now: number): number {
  const windowSeconds = CFG.QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS;
  if (
    windowSeconds === 0 ||
    CFG.LADDER_PRICE_MODEL !== LADDER_PRICE_MODEL.GROWTH_SPACE ||
    STATE.ladderNearTicksOverride !== null ||
    !STATE.asset
  ) {
    return Infinity;
  }

  const expiresAt = Number(STATE.asset.expiration) * 1_000;
  // Quote spacing uses whole seconds remaining. Wake on the next boundary.
  const nextSecond = (Math.floor(now / 1_000) + 1) * 1_000;
  return Math.min(expiresAt, Math.max(nextSecond, expiresAt - windowSeconds * 1_000));
}

export type CoordinatorStepContext = {
  wallet: Wallet;
  queue: RuntimeEventQueue;
  localBook: LocalOrderBookState;
  privateStream: PrivateStream;
  requestSweep?: () => void;
  nextEpochCheck: number;
  epochRefreshRequested: boolean;
  nextPrivateRefresh: number;
  balanceRefreshPending: boolean;
  nextQuote: number;
  nextAggression: number;
  bookReady: boolean;
  assetReady: boolean;
  signal?: AbortSignal;
  externalTopOfBook?: ExternalTopOfBookSubscription;
};

export async function runRuntimeCoordinator(
  wallet: Wallet,
  queue: RuntimeEventQueue,
  signal?: AbortSignal,
  botContext: BotContext = undefined as unknown as BotContext,
  requestSweep?: () => void,
): Promise<void> {
  if (!botContext) {
    return runCoordinatorLoop(wallet, queue, signal, requestSweep);
  }
  return runWithBotContext(botContext, () =>
    runCoordinatorLoop(wallet, queue, signal, requestSweep),
  );
}

async function runCoordinatorLoop(
  wallet: Wallet,
  queue: RuntimeEventQueue,
  signal?: AbortSignal,
  requestSweep?: () => void,
): Promise<void> {
  const controller = new AbortController();
  const tradingQueue = new RuntimeEventQueue();
  const { externalQuoteFilter, state } = getBotContext();
  const context: CoordinatorStepContext = {
    wallet,
    queue: tradingQueue,
    requestSweep,
    localBook: createLocalOrderBookState(BigInt(CFG.ASSET_ID)),
    privateStream: { seqId: null, buffered: [], disconnected: false, requiredSnapshotSeq: 0n },
    nextEpochCheck: 0,
    epochRefreshRequested: true,
    nextPrivateRefresh: 0,
    balanceRefreshPending: false,
    nextQuote: 0,
    nextAggression: 0,
    bookReady: false,
    assetReady: true,
    signal: controller.signal,
    externalTopOfBook:
      externalQuoteFilter && !CFG.IS_TAKER
        ? new ExternalTopOfBookSubscription(externalQuoteFilter, state, tradingQueue)
        : undefined,
  };

  const stop = () => {
    controller.abort();
    context.externalTopOfBook?.close();
    context.bookReady = false;
    STATE.book = null;
    queue.wake();
    tradingQueue.wake();
  };

  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();

  let marketFailure: Error | undefined;
  const marketTask = runMarketDataLoop(context, queue, tradingQueue, controller.signal).catch(
    (error: unknown) => {
      marketFailure = error instanceof Error ? error : new Error(errorMessage(error));
      stop();
    },
  );

  try {
    if (controller.signal.aborted) return;
    context.externalTopOfBook?.syncMarket();

    const ready = await resyncBook(context.localBook, controller.signal);
    if (controller.signal.aborted) {
      if (marketFailure) throw marketFailure;
      return;
    }
    context.bookReady = ready && !context.localBook.needsResync && !context.localBook.closed;
    await refreshCoordinatorState(context);
    context.nextEpochCheck = nowMs();
    context.nextQuote = nowMs();
    context.nextAggression = nowMs() + jitter(CFG.AGGRESS_MS, CFG.AGGRESS_JITTER_MS);

    while (!controller.signal.aborted) {
      await runCoordinatorStep(context);
    }
    if (marketFailure) throw marketFailure;
  } finally {
    stop();
    await marketTask;
    signal?.removeEventListener("abort", stop);
  }
}

async function refreshCoordinatorState(context: CoordinatorStepContext): Promise<boolean> {
  const { localBook, privateStream } = context;
  const version = localBook.resyncVersion;
  const epoch = STATE.epoch;
  const baseline = await refreshPrivateState(context.wallet, privateStream);
  context.nextPrivateRefresh = nowMs() + CFG.PRIVATE_REFRESH_MS;
  if (
    baseline != null &&
    privateStream.seqId == null &&
    version === localBook.resyncVersion &&
    epoch === STATE.epoch &&
    !context.signal?.aborted
  ) {
    recoverPrivateStream(context, baseline, context.queue);
  }
  return baseline != null;
}

function flattenStreamReady(context: CoordinatorStepContext): boolean {
  return (
    !context.signal?.aborted &&
    context.bookReady &&
    context.assetReady &&
    !context.localBook.needsResync &&
    !context.localBook.closed &&
    !context.privateStream.disconnected &&
    context.privateStream.seqId != null &&
    !newerEpochObserved(context.privateStream) &&
    canTradeCurrentAsset(STATE)
  );
}

async function drainFlattenOrders(context: CoordinatorStepContext, flatten: FlattenState) {
  if (
    flatten.epoch !== STATE.epoch ||
    isCurrentEpochExpired(STATE) ||
    isEpochResolved(STATE, flatten.epoch)
  ) {
    flatten.phase = "blocked";
    flatten.reason = "The flatten epoch is no longer tradable";
    return;
  }

  flatten.nextAttemptAt = nowMs() + FLATTEN_DRAIN_RETRY_MS;
  if (!flattenStreamReady(context)) {
    flatten.reason = "Waiting for the order stream to synchronize";
    return;
  }

  for (const order of STATE.pending.values()) {
    INTENTS.getOrCreate({
      kind: "cancel",
      assetId: CFG.ASSET_ID,
      epoch: flatten.epoch,
      slot: order.id,
      targetOrderHash: order.id,
    });
  }
  const ordersCancelled = await reconcileOrderIntents(context.wallet, context.privateStream);
  if (STATE.flatten !== flatten || STATE.epoch !== flatten.epoch || context.signal?.aborted) return;

  // A cancellation can race a fill. Read orders and inventory together after the cancel pass.
  const refreshed = await refreshCoordinatorState(context);
  if (STATE.flatten !== flatten || STATE.epoch !== flatten.epoch || context.signal?.aborted) return;

  context.balanceRefreshPending = !refreshed || STATE.balanceTracking.requiredTxId > 0n;
  const blocker = ordersCancelled
    ? flattenReconciliationBlocker(flatten.epoch)
    : "Waiting for resting orders to clear";
  if (blocker) {
    flatten.reason = blocker;
  } else if (context.balanceRefreshPending || !flattenStreamReady(context)) {
    flatten.reason = "Waiting for a position snapshot that covers the order updates";
  } else {
    flatten.phase = "closing";
    flatten.nextAttemptAt = 0;
    delete flatten.reason;
  }
}

function verificationDeadline(context: CoordinatorStepContext): number {
  const pause = STATE.sharpMovePause;
  if (
    !pause ||
    pause.epoch !== STATE.epoch ||
    context.privateStream.disconnected ||
    context.localBook.closed ||
    pause.sweepInFlight ||
    pause.needsSweep ||
    !hasFreshFairValue()
  )
    return Infinity;
  return Math.max(pause.quietUntil, pause.nextVerificationAt);
}

function finishPauseVerification(context: CoordinatorStepContext, pause: SharpMovePause): void {
  pause.nextVerificationAt = nowMs() + SHARP_MOVE_VERIFICATION_RETRY_MS;
  if (STATE.pending.size > 0) return;
  const intent = INTENTS.getOutstanding().find(
    (intent) => intent.epoch === pause.epoch && intent.kind !== "cancel",
  );
  const submission = Array.from(STATE.ownOrders.orders.values()).find(
    (order) => order.submissionPending || order.status === "submitted",
  );
  if (intent || submission) {
    logger.warn(
      "sharp-move resume waiting for order",
      submission?.order.id ?? intent?.expectedOrderHash ?? intent?.intentId,
    );
    return;
  }
  STATE.sharpMovePause = null;
  STATE.makerQuoteReference = null;
  context.nextQuote = 0;
}

function unknownOrderIntents() {
  return INTENTS.getOutstanding().filter(
    (intent) =>
      intent.status === "unknown" &&
      intent.assetId === CFG.ASSET_ID &&
      intent.epoch === STATE.epoch,
  );
}

function recoveryDeadline(context: CoordinatorStepContext): number {
  if (context.privateStream.disconnected || context.localBook.closed) return Infinity;
  return Math.min(
    ...unknownOrderIntents()
      .filter(
        (intent) =>
          intent.recoveryStatus ||
          intent.requestHash ||
          (intent.kind === "place" && intent.expectedOrderHash),
      )
      .map((intent) => intent.nextRecoveryAt),
  );
}

export async function runCoordinatorStep(context: CoordinatorStepContext): Promise<void> {
  const { queue, localBook, wallet } = context;
  const flatten = STATE.flatten;
  const nextTradingAction = flatten
    ? flatten.phase === "draining" || flatten.phase === "closing"
      ? flatten.nextAttemptAt
      : Infinity
    : CFG.IS_TAKER
      ? context.nextAggression
      : context.nextQuote;
  const nextRefresh =
    context.privateStream.disconnected || localBook.closed ? Infinity : context.nextPrivateRefresh;
  const nextAction = Math.min(
    context.nextEpochCheck,
    nextTradingAction,
    nextRefresh,
    verificationDeadline(context),
    recoveryDeadline(context),
    context.externalTopOfBook?.nextExpiryAt() ?? Infinity,
  );
  await queue.wait(Math.max(0, nextAction - nowMs()));

  if (context.signal?.aborted) return;
  context.externalTopOfBook?.expire();

  const events = queue.drain();
  if (STATE.flatten === null && events.some((event) => event.type === "flatten-changed")) {
    context.nextQuote = 0;
    context.nextAggression = 0;
  }
  const actions = processEvents(localBook, events);
  context.epochRefreshRequested ||= actions.epochRefreshRequested;
  if (actions.resolved) context.nextEpochCheck = 0;

  // Checked every step rather than on the quote interval so quotes come off
  // the book as soon as the reference price goes stale.
  if (!CFG.IS_TAKER) {
    if (isCurrentEpochExpired(STATE)) {
      await cancelQuotesForExpiredEpoch(wallet);
    } else if (!localBook.closed) {
      if (shouldPauseForFairValue(STATE.book)) {
        await cancelQuotesWhileStale(wallet);
      } else {
        STATE.staleQuoteCheck = null;
      }
    }
  }
  let bookReady = context.bookReady && !localBook.needsResync;

  if (!context.privateStream.disconnected && actions.needsResync && localBook.needsResync) {
    bookReady = await resyncBook(localBook, context.signal);
  }

  const epochCheckTime = nowMs();
  let epochNeedsRefresh = false;
  if (epochCheckTime >= context.nextEpochCheck) {
    if (
      context.epochRefreshRequested ||
      !context.assetReady ||
      !canTradeCurrentAsset(STATE, epochCheckTime) ||
      newerEpochObserved(context.privateStream)
    ) {
      context.epochRefreshRequested = false;
      const epochBefore = STATE.epoch;
      try {
        const epochStatus = await runAssetEpochCheck(wallet, context.privateStream);
        context.assetReady = true;
        const newlyResolved =
          !localBook.closed &&
          localBook.epoch === STATE.epoch &&
          (STATE.resolvedEpoch === STATE.epoch ||
            (STATE.asset?.epoch === STATE.epoch && STATE.asset.isResolved));
        if (newlyResolved) {
          STATE.resolvedEpoch = STATE.epoch;
          closeOrderBook(localBook);
        }
        if (epochStatus.changed || STATE.epoch !== epochBefore || newlyResolved) {
          context.externalTopOfBook?.syncMarket();
          context.privateStream.seqId = null;
          if (localBook.epoch !== STATE.epoch) context.privateStream.requiredSnapshotSeq = 0n;
          context.privateStream.buffered = context.privateStream.buffered.filter(
            (update) => update.epoch === STATE.epoch,
          );
          context.bookReady = false;
          bookReady = await resyncBook(localBook, context.signal);
          epochNeedsRefresh = true;
        }
      } catch (error: unknown) {
        context.assetReady = false;
        logger.warn("asset state refresh failed; trading is paused:", errorMessage(error));
      }
    } else if (STATE.settlingEpochs.size > 0) {
      await reconcileSettlingEpochs(wallet);
    }
    context.nextEpochCheck = nowMs() + EPOCH_CHECK_MS;
  }
  context.externalTopOfBook?.syncMarket();

  const wasRecovering = unknownOrderIntents().length > 0;
  const recoveryDue = nowMs() >= recoveryDeadline(context);
  if (recoveryDue) await recoverUnknownOrderIntents();
  const recoveryRefreshDue =
    recoveryDue && unknownOrderIntents().some((intent) => intent.recoveryStatus != null);

  const publishVerifiedBalance = () =>
    !localBook.closed &&
    !localBook.needsResync &&
    !context.privateStream.disconnected &&
    context.privateStream.seqId != null &&
    !newerEpochObserved(context.privateStream) &&
    Array.from(STATE.settlingEpochs.values()).every((epoch) => epoch.streamSeq != null) &&
    STATE.balanceTracking.verified &&
    publishLocalBalance(STATE, INTENTS.getOutstanding());
  const wasWaitingForBalance = context.balanceRefreshPending;
  const needsBalance =
    (actions.activeFillOccurred ||
      STATE.balanceTracking.requiredTxId > 0n ||
      STATE.balanceTracking.verified) &&
    !publishVerifiedBalance();
  if (needsBalance) STATE.balanceTracking.verified = false;
  context.balanceRefreshPending ||= needsBalance;

  const pause = STATE.sharpMovePause;
  const verificationDue = pause != null && nowMs() >= verificationDeadline(context);
  const verify =
    verificationDue &&
    !Array.from(STATE.ownOrders.orders.values()).some((order) => order.submissionPending);
  if (verificationDue && !verify) pause.nextVerificationAt = nowMs() + EPOCH_CHECK_MS;
  const sweepCount = pause?.sweepCount;
  const quietUntil = pause?.quietUntil;
  const bookVersion = localBook.resyncVersion;
  const fullRefreshDue =
    recoveryRefreshDue ||
    verify ||
    epochNeedsRefresh ||
    (!context.privateStream.disconnected &&
      (actions.needsResync ||
        actions.settlementRefreshDue ||
        (!localBook.closed &&
          (context.privateStream.seqId == null || nowMs() >= context.nextPrivateRefresh))));

  if (fullRefreshDue) {
    const refreshed = await refreshCoordinatorState(context);
    // Keep a saved receipt across failed or conflicting snapshots without refreshing on every event.
    for (const intent of unknownOrderIntents()) {
      if (intent.recoveryStatus) intent.nextRecoveryAt = nowMs() + EPOCH_CHECK_MS;
    }
    if (context.balanceRefreshPending) context.balanceRefreshPending = !refreshed;
    if (
      pause &&
      pause === STATE.sharpMovePause &&
      pause.epoch === STATE.epoch &&
      !context.signal?.aborted
    ) {
      if (STATE.pending.size && !pause.sweepInFlight && !pause.needsSweep) context.requestSweep?.();
      if (verify) {
        const ready =
          refreshed &&
          nowMs() >= verificationDeadline(context) &&
          sweepCount === pause.sweepCount &&
          bookVersion === localBook.resyncVersion &&
          context.privateStream.seqId != null &&
          !localBook.needsResync &&
          bookReady &&
          context.assetReady &&
          canTradeCurrentAsset(STATE) &&
          STATE.book?.epoch === pause.epoch &&
          quietUntil === pause.quietUntil;
        if (ready) finishPauseVerification(context, pause);
        else pause.nextVerificationAt = nowMs() + SHARP_MOVE_VERIFICATION_RETRY_MS;
      }
    }
  } else if (
    needsBalance &&
    !wasWaitingForBalance &&
    !localBook.closed &&
    !context.privateStream.disconnected &&
    context.privateStream.seqId != null
  ) {
    context.balanceRefreshPending = !(await refreshAccountBalance());
  }

  // Market events can arrive while either HTTP refresh is running.
  if (STATE.balanceTracking.requiredTxId > 0n) context.balanceRefreshPending = true;
  if (fullRefreshDue && STATE.balanceTracking.verified && !publishVerifiedBalance()) {
    context.balanceRefreshPending = true;
  }
  if (context.balanceRefreshPending && (fullRefreshDue || !wasWaitingForBalance)) {
    context.nextPrivateRefresh = Math.min(context.nextPrivateRefresh, nowMs() + EPOCH_CHECK_MS);
  }
  if (wasWaitingForBalance && !context.balanceRefreshPending) actions.quoteUpdateDue = true;
  const recoveryPending = unknownOrderIntents().length > 0;
  if (wasRecovering && !recoveryPending) actions.quoteUpdateDue = true;

  context.bookReady =
    bookReady && !localBook.needsResync && !localBook.closed && STATE.book?.epoch === STATE.epoch;
  const currentFlatten = STATE.flatten;
  if (currentFlatten) {
    if (nowMs() >= currentFlatten.nextAttemptAt) {
      if (
        currentFlatten.phase === "closing" &&
        (!flattenStreamReady(context) || context.balanceRefreshPending)
      ) {
        currentFlatten.phase = "draining";
      }
      if (currentFlatten.phase === "draining") await drainFlattenOrders(context, currentFlatten);
      else if (currentFlatten.phase === "closing") {
        await runFlattenClose(wallet, currentFlatten, context.privateStream, context.signal);
      }
    }
    return;
  }

  const tradingEnabled =
    !newerEpochObserved(context.privateStream) &&
    (CFG.IS_TAKER || STATE.sharpMovePause?.epoch !== STATE.epoch) &&
    !context.balanceRefreshPending &&
    !recoveryPending &&
    !context.signal?.aborted &&
    context.bookReady &&
    context.privateStream.seqId != null &&
    context.assetReady &&
    canTradeCurrentAsset(STATE);

  if (!tradingEnabled) {
    if (getBotContext().externalQuoteFilter && !context.signal?.aborted) {
      await cancelViolatingExternalQuotes(wallet, context.privateStream);
    }
    context.nextQuote = context.nextEpochCheck;
    context.nextAggression = context.nextEpochCheck;
    return;
  }

  const oracleRepriceDue = actions.oracleChanged && hasFreshFairValue();
  const now = nowMs();

  if (
    tradingEnabled &&
    !CFG.IS_TAKER &&
    (now >= context.nextQuote || actions.quoteUpdateDue || actions.needsResync || oracleRepriceDue)
  ) {
    const result = await runQuoteMaintenance(wallet, context.privateStream);
    if (result === "paused" && shouldPauseForFairValue(STATE.book)) {
      await cancelQuotesWhileStale(wallet);
    } else if (
      result === "paused" &&
      getBotContext().externalQuoteFilter &&
      !context.signal?.aborted
    ) {
      await cancelViolatingExternalQuotes(wallet, context.privateStream);
    }
    context.nextQuote =
      result === "reprice"
        ? nowMs()
        : Math.min(
            now + jitter(CFG.QUOTE_LOOP_MS, CFG.QUOTE_JITTER_MS),
            nextExpiryWidenQuoteAt(now),
          );
  }

  if (tradingEnabled && CFG.IS_TAKER && now >= context.nextAggression) {
    await runAggression(wallet);
    context.nextAggression = now + jitter(CFG.AGGRESS_MS, CFG.AGGRESS_JITTER_MS);
  }
}

function processEvents(
  book: LocalOrderBookState,
  events: RuntimeEvent[],
): {
  needsResync: boolean;
  quoteUpdateDue: boolean;
  activeFillOccurred: boolean;
  settlementRefreshDue: boolean;
  oracleChanged: boolean;
  resolved: boolean;
  epochRefreshRequested: boolean;
} {
  let needsResync = book.needsResync;
  let quoteUpdateDue = false;
  let activeFillOccurred = false;
  let settlementRefreshDue = false;
  let oracleChanged = false;
  let resolved = false;
  let epochRefreshRequested = false;

  for (const event of events) {
    if (event.type === "market-resync") {
      needsResync = true;
      epochRefreshRequested = true;
    } else if (event.type === "newer-epoch-observed" && event.epoch > STATE.epoch) {
      epochRefreshRequested = true;
    } else if (event.type === "market-resolved" && event.epoch === STATE.epoch) {
      needsResync = true;
      epochRefreshRequested = true;
      resolved = true;
    } else if (event.type === "market-resolved" && STATE.settlingEpochs.has(event.epoch)) {
      resolved = true;
      settlementRefreshDue = true;
    } else if (event.type === "oracle-state-changed") {
      oracleChanged = true;
    } else if (
      event.type === "quote-settings-changed" ||
      event.type === "flatten-changed" ||
      event.type === "external-top-of-book-changed"
    ) {
      quoteUpdateDue = true;
    } else if (
      event.type === "book-price-changed" &&
      event.assetId === book.assetId &&
      event.epoch === STATE.epoch
    ) {
      quoteUpdateDue = true;
    } else if (event.type === "own-order-changed" && STATE.settlingEpochs.has(event.epoch)) {
      settlementRefreshDue ||= event.trade;
    } else if (event.type === "own-order-changed" && event.epoch === STATE.epoch) {
      quoteUpdateDue = true;
      activeFillOccurred ||= event.trade;
    }
  }

  return {
    needsResync,
    quoteUpdateDue,
    activeFillOccurred,
    settlementRefreshDue,
    oracleChanged,
    resolved,
    epochRefreshRequested,
  };
}
