import type { WebSocketMarketUpdate } from "@gammaswap/v2-exchange-sdk";
import { processOwnMarketUpdate, resolveOwnOrderEpoch } from "./ownOrders.js";
import type { SettlingEpoch, EpochOrderState } from "./state.js";
import { apiGetBook } from "../api/api.js";
import { RUNTIME_CFG as CFG, RUNTIME_STATE as STATE } from "./context.js";
import { RuntimeEventQueue } from "./events.js";
import {
  applyMarketUpdate,
  buildBookSnapshot,
  closeOrderBook,
  installBookSnapshot,
  type LocalOrderBookState,
} from "./orderbookReducer.js";
import { bestBidAsk, midPrice } from "./strategy.js";
import type { BookSnapshot } from "../utils/types.js";
import { errorMessage, nowMs } from "../utils/utils.js";
import { Logger } from "../utils/logger.js";

const logger = new Logger("marketData");

type MarketContext = {
  requestSweep?: () => void;
  localBook: LocalOrderBookState;
  bookReady: boolean;
  privateStream: PrivateStream;
};

export type PrivateStream = {
  newestObservedEpoch?: bigint;
  disconnected: boolean;
  requiredSnapshotSeq: bigint;
  seqId: bigint | null;
  buffered: WebSocketMarketUpdate[];
};

export function newerEpochObserved(stream?: PrivateStream): boolean {
  return stream?.newestObservedEpoch != null && stream.newestObservedEpoch > STATE.epoch;
}

function publishOwnUpdate(
  update: WebSocketMarketUpdate,
  trading: RuntimeEventQueue,
  state?: EpochOrderState,
  requestSweep?: () => void,
): boolean {
  const effect = processOwnMarketUpdate(update, state);
  if (effect === "changed") {
    if (
      STATE.sharpMovePause?.epoch === update.epoch &&
      (update.type === "order" || update.type === "trade") &&
      STATE.pending.has(update.data.orderId)
    )
      requestSweep?.();
    trading.publish({
      type: "own-order-changed",
      epoch: update.epoch,
      trade: update.type === "trade",
    });
  }
  return effect !== "recover";
}

function applySettlingUpdate(
  previous: SettlingEpoch,
  update: WebSocketMarketUpdate,
  trading: RuntimeEventQueue,
): void {
  if (previous.state.resolvedEpoch === update.epoch) return;
  if (update.type === "resolution") {
    resolveOwnOrderEpoch(previous.state);
    trading.publish({ type: "market-resolved", epoch: update.epoch });
    return;
  }
  if (previous.streamSeq == null || update.seqId <= previous.streamSeq) return;
  if (update.seqId !== previous.streamSeq + 1n) {
    STATE.balanceTracking.verified = false;
    previous.streamSeq = null;
    return;
  }
  previous.streamSeq = publishOwnUpdate(update, trading, previous.state) ? update.seqId : null;
  if (previous.streamSeq == null) STATE.balanceTracking.verified = false;
}

/** Bridge independently tagged HTTP snapshots to the live stream before enabling placements. */
export function recoverPrivateStream(
  context: MarketContext,
  baseline: bigint,
  trading: RuntimeEventQueue,
): boolean {
  const { privateStream: stream, localBook: book } = context;
  if (book.closed || book.needsResync || book.epoch !== STATE.epoch || book.seqId == null)
    return false;
  if (stream.disconnected || baseline < stream.requiredSnapshotSeq) return false;
  let seq = baseline;
  for (const update of stream.buffered) {
    if (update.epoch !== book.epoch) continue;
    if (update.seqId > seq + 1n) return false;
    // At startup a newer pending snapshot can omit an order filled since the
    // position snapshot. Without its hash we need a position covering that fill.
    if (
      update.type === "trade" &&
      update.data.id !== 0n &&
      STATE.inventorySeq?.epoch === update.epoch &&
      update.seqId > STATE.inventorySeq.seqId &&
      STATE.ownOrders.seqId != null &&
      update.seqId <= STATE.ownOrders.seqId &&
      !STATE.ownOrders.orders.has(update.data.orderId)
    )
      return false;
    if (!publishOwnUpdate(update, trading, undefined, context.requestSweep)) {
      stream.requiredSnapshotSeq = update.seqId;
      return false;
    }
    if (update.seqId > seq) seq = update.seqId;
  }
  if (seq < book.seqId) return false;
  stream.seqId = seq;
  stream.buffered = [];
  return true;
}

function makerBookPrices(book: BookSnapshot) {
  const displayed = bestBidAsk(book);
  const external = STATE.pending.size ? bestBidAsk(book, new Set(STATE.pending.keys())) : displayed;
  return {
    bid: displayed.bid,
    ask: displayed.ask,
    externalBid: external.bid,
    externalAsk: external.ask,
  };
}

function publishLocalBook(book: LocalOrderBookState): BookSnapshot {
  const snapshot = buildBookSnapshot(book);
  STATE.book = snapshot;
  STATE.lastMid = midPrice(snapshot);
  STATE.bookUpdatedAtMs = nowMs();
  return snapshot;
}

export async function resyncBook(
  book: LocalOrderBookState,
  signal?: AbortSignal,
): Promise<boolean> {
  const epoch = STATE.epoch;
  if (book.epoch !== epoch) {
    book.epoch = epoch;
    book.seqId = null;
    book.closed = false;
    book.buffered = [];
    book.resyncVersion += 1;
  }
  const resyncVersion = book.resyncVersion;
  book.needsResync = true;
  STATE.book = null;

  try {
    const snapshot = await apiGetBook(epoch);
    if (
      signal?.aborted ||
      STATE.epoch !== epoch ||
      snapshot.epoch !== epoch ||
      snapshot.assetId !== book.assetId ||
      (book.resyncVersion !== resyncVersion && !book.closed)
    ) {
      return false;
    }
    if (STATE.resolvedEpoch === epoch || (STATE.asset?.epoch === epoch && STATE.asset.isResolved)) {
      closeOrderBook(book);
    }
    if (!installBookSnapshot(book, snapshot)) return false;

    if (book.closed) {
      STATE.resolvedEpoch = epoch;
      STATE.book = null;
    } else {
      publishLocalBook(book);
    }
    return true;
  } catch (error: unknown) {
    logger.warn("orderbook resync failed:", errorMessage(error));
    return false;
  }
}

export async function runMarketDataLoop(
  context: MarketContext,
  input: RuntimeEventQueue,
  trading: RuntimeEventQueue,
  signal: AbortSignal,
): Promise<void> {
  const book = context.localBook;
  let lastUpdate: WebSocketMarketUpdate | null = null;

  const invalidate = (reason: string, notify: boolean) => {
    STATE.balanceTracking.verified = false;
    context.privateStream.seqId = null;
    context.privateStream.buffered = [];
    book.buffered = [];
    book.resyncVersion += 1;
    book.needsResync = true;
    context.bookReady = false;
    STATE.book = null;
    if (notify) trading.publish({ type: "market-resync", reason });
  };

  while (!signal.aborted) {
    await input.wait(1_000);
    if (signal.aborted) break;

    let changed = false;
    let pricesBefore: ReturnType<typeof makerBookPrices> | undefined;

    for (const event of input.drain()) {
      if (
        event.type === "oracle-state-changed" ||
        event.type === "quote-settings-changed" ||
        event.type === "flatten-changed"
      ) {
        trading.publish(event);
        continue;
      }
      if (event.type === "market-disconnected" || event.type === "market-resync") {
        if (event.type === "market-disconnected") context.privateStream.disconnected = true;
        for (const previous of STATE.settlingEpochs.values()) previous.streamSeq = null;
        lastUpdate = null;
        invalidate(event.type === "market-resync" ? event.reason : "orderbook disconnected", true);
        continue;
      }
      if (event.type !== "market") continue;

      const update = event.update;
      if (update.assetId !== book.assetId) continue;
      if (update.epoch < STATE.epoch) {
        const previous = STATE.settlingEpochs.get(update.epoch);
        if (previous) applySettlingUpdate(previous, update, trading);
        continue;
      }

      if (context.privateStream.disconnected) {
        context.privateStream.disconnected = false;
        invalidate("orderbook subscription resumed", true);
      }
      if (update.epoch > STATE.epoch) {
        const stream = context.privateStream;
        if (stream.newestObservedEpoch == null || update.epoch > stream.newestObservedEpoch) {
          stream.newestObservedEpoch = update.epoch;
          trading.publish({ type: "newer-epoch-observed", epoch: update.epoch });
        }
        continue;
      }

      if (book.epoch !== STATE.epoch) {
        invalidate("asset epoch changed", !book.needsResync);
        context.privateStream.requiredSnapshotSeq = 0n;
        book.epoch = STATE.epoch;
        book.seqId = null;
        book.closed = false;
        book.buffered = [];
        lastUpdate = null;
      }

      if (book.closed) continue;

      if (update.type === "resolution") {
        context.privateStream.seqId = null;
        context.privateStream.buffered = [];
        applyMarketUpdate(book, update);
        resolveOwnOrderEpoch();
        context.bookReady = false;
        STATE.book = null;
        book.needsResync = true;
        trading.publish({ type: "market-resolved", epoch: update.epoch });
        continue;
      }

      if (lastUpdate?.epoch === update.epoch && update.seqId < lastUpdate.seqId) {
        invalidate("orderbook sequence regressed", true);
      }
      lastUpdate = update;

      const stream = context.privateStream;
      if (stream.seqId != null && update.seqId > stream.seqId + 1n) {
        invalidate("private order stream sequence gap", true);
      }

      // An installed snapshot may already include queued updates.
      const coveredByBook =
        !book.needsResync &&
        update.assetId === book.assetId &&
        update.epoch === book.epoch &&
        book.seqId !== null &&
        update.seqId <= book.seqId;

      const wasSynchronized = !book.needsResync;
      if (!CFG.IS_TAKER && !pricesBefore && wasSynchronized && STATE.book?.epoch === update.epoch) {
        pricesBefore = makerBookPrices(STATE.book);
      }
      const result = coveredByBook ? "duplicate" : applyMarketUpdate(book, update);

      if (result === "buffered" || result === "invalid") {
        if (wasSynchronized) {
          invalidate("orderbook sequence requires resync", true);
          book.buffered.push(update);
        }
      } else if (result === "applied") {
        changed = true;
      }

      if (stream.seqId != null && update.seqId > stream.seqId) {
        if (publishOwnUpdate(update, trading, undefined, context.requestSweep))
          stream.seqId = update.seqId;
        else {
          stream.requiredSnapshotSeq = update.seqId;
          invalidate("own fill requires private snapshots", true);
        }
      }
      if (stream.seqId == null) {
        // A fresh snapshot must cover discarded events if recovery takes too long.
        if (stream.buffered.length >= 4096) stream.buffered = [];
        stream.buffered.push(update);
      }
    }

    if (changed && !book.needsResync && !book.closed && book.epoch === STATE.epoch) {
      const snapshot = publishLocalBook(book);
      if (pricesBefore) {
        const after = makerBookPrices(snapshot);
        if (
          pricesBefore.bid !== after.bid ||
          pricesBefore.ask !== after.ask ||
          pricesBefore.externalBid !== after.externalBid ||
          pricesBefore.externalAsk !== after.externalAsk
        ) {
          trading.publish({
            type: "book-price-changed",
            assetId: snapshot.assetId,
            epoch: snapshot.epoch,
          });
        }
      }
    }
  }
}
