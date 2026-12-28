import type { BalanceTracking } from "./accountBalance.js";
import type { ExternalTopOfBook } from "../topOfBook.js";
import { CFG, type Side } from "../config/config.js";
import { decodeAssetId, getSymbolIdFromAssetId } from "../utils/assetIdUtils.js";
import type { Asset, BookSnapshot, PendingOrder, OrderKey } from "../utils/types.js";
import { assertProtocolPrice, assertProtocolSize } from "../utils/protocolPrice.js";
import type { RuntimeEventQueue } from "./events.js";
import type { OwnOrderTrackingState } from "./ownOrders.js";
import { TreeMap } from "data-structure-typed";

function compareSellOrderKeys(a: OrderKey, b: OrderKey): number {
  // Best sell price first: lower price wins
  if (a.price !== b.price) {
    return a.price - b.price;
  }

  // Same price: earlier order wins
  if (a.time !== b.time) {
    return a.time - b.time;
  }

  // Same price and time: unique deterministic tie-breaker
  return a.id.localeCompare(b.id);
}

function compareBuyOrderKeys(a: OrderKey, b: OrderKey): number {
  if (a.price !== b.price) {
    return b.price - a.price;
  }

  if (a.time !== b.time) {
    return a.time - b.time;
  }

  return a.id.localeCompare(b.id);
}

export type EpochOrderState = Pick<
  RuntimeState,
  | "epoch"
  | "pending"
  | "pendingBuys"
  | "pendingSells"
  | "ownOrders"
  | "invBase"
  | "inventorySeq"
  | "lastTradeTime"
  | "asset"
  | "resolvedEpoch"
  | "expiredEpoch"
>;
export type SettlingEpoch = { state: EpochOrderState; streamSeq: bigint | null };

export type SharpMovePause = {
  epoch: bigint;
  quietAnchorPrice: number;
  quietUntil: number;
  sweepInFlight: boolean;
  needsSweep: boolean;
  nextSweepAt: number;
  sweepCount: number;
  nextVerificationAt: number;
};

export type FlattenOptions = {
  side: Side;
  limitPrice: number;
  maxSize: number;
};

export type FlattenState = FlattenOptions & {
  epoch: bigint;
  phase: "draining" | "closing" | "flat" | "blocked";
  nextAttemptAt: number;
  reason?: string;
};

export type RestoredFlattenPause = {
  epoch: bigint;
  phase: "paused";
  nextAttemptAt: number;
  reason: string;
};

export type RuntimeState = {
  externalTopOfBook: ExternalTopOfBook | null;
  flatten: FlattenState | RestoredFlattenPause | null;
  makerQuoteReference: { epoch: bigint; price: number } | null;
  ladderNearTicksOverride: number | null;
  ladderSpacingRevision: number;
  reconciledLadderSpacingRevision: number;
  staleQuoteCheck: { epoch: bigint; nextCheckAt: number } | null;
  sharpMovePause: SharpMovePause | null;
  settlingEpochs: Map<bigint, SettlingEpoch>;
  asset: Asset | null;
  periodLength: number | null;
  book: BookSnapshot | null;
  bookUpdatedAtMs: number;
  pending: Map<string, PendingOrder>;
  pendingBuys: TreeMap<OrderKey, PendingOrder>;
  pendingSells: TreeMap<OrderKey, PendingOrder>;
  localOrderTs: Map<string, number>;
  ownOrders: OwnOrderTrackingState;
  balanceTracking: BalanceTracking;
  accountBalance: number;
  baseBal: number;
  invBase: number;
  inventorySeq: { epoch: bigint; seqId: bigint } | null;
  resolvedEpoch: bigint | null;
  expiredEpoch: bigint | null;
  aggressionBlockedEpoch: bigint | null;
  epoch: bigint;
  lastMid: number;
  quoteModel: {
    updatedAtMs: number;
    bookMid: number;
    referencePrice: number;
    gamma: number;
    inventorySkew: number;
    calculatedBid: number;
    calculatedAsk: number;
    calculatedMid: number;
    bidSize: number;
    askSize: number;
  } | null;
  fairValue: {
    protocolPrice: number;
    probability: number;
    spot: bigint;
    strike: bigint;
    expiresInSec: number;
    updatedAtMs: number;
  } | null;
  oracle: {
    symbolId: string;
    price: bigint | null;
    ts: bigint | null;
    receivedAtMs: number;
    stale: boolean;
    connected: boolean;
  };
  account: string;
  lastTradeTime: number;
};

function emptyOrderState(): Pick<
  EpochOrderState,
  "pending" | "pendingBuys" | "pendingSells" | "ownOrders" | "invBase" | "inventorySeq"
> {
  return {
    pending: new Map(),
    pendingBuys: new TreeMap([], { comparator: compareBuyOrderKeys }),
    pendingSells: new TreeMap([], { comparator: compareSellOrderKeys }),
    ownOrders: { epoch: null, seqId: null, orders: new Map() },
    invBase: 0,
    inventorySeq: null,
  };
}

export function retainUnresolvedEpoch(state: RuntimeState, streamSeq: bigint | null): void {
  state.settlingEpochs.set(state.epoch, {
    streamSeq,
    state: {
      epoch: state.epoch,
      asset: state.asset,
      resolvedEpoch: state.resolvedEpoch,
      expiredEpoch: state.expiredEpoch,
      pending: state.pending,
      pendingBuys: state.pendingBuys,
      pendingSells: state.pendingSells,
      ownOrders: state.ownOrders,
      invBase: state.invBase,
      inventorySeq: state.inventorySeq,
      lastTradeTime: state.lastTradeTime,
    },
  });
  Object.assign(state, emptyOrderState());
}

export function createInitialState(config = CFG): RuntimeState {
  return {
    ...emptyOrderState(),
    externalTopOfBook: null,
    flatten: null,
    settlingEpochs: new Map(),
    asset: null,
    periodLength: null,
    book: null,
    bookUpdatedAtMs: 0,
    localOrderTs: new Map(),
    balanceTracking: {
      snapshot: null,
      requiredTxId: 0n,
      snapshotUsable: false,
      verified: false,
      orderRevision: 0,
    },
    accountBalance: 0,
    baseBal: 0,
    resolvedEpoch: null,
    expiredEpoch: null,
    aggressionBlockedEpoch: null,
    epoch: 0n,
    lastMid: config.AGGRESSION_CENTER_PRICE,
    quoteModel: null,
    makerQuoteReference: null,
    ladderNearTicksOverride: null,
    ladderSpacingRevision: 0,
    reconciledLadderSpacingRevision: 0,
    staleQuoteCheck: null,
    sharpMovePause: null,
    fairValue: null,
    oracle: {
      symbolId: "",
      price: null,
      ts: null,
      receivedAtMs: 0,
      stale: true,
      connected: false,
    },
    account: "",
    lastTradeTime: 0,
  };
}

export function startFlatten(
  state: RuntimeState,
  queue: RuntimeEventQueue,
  options: FlattenOptions,
  persistPause?: () => void,
): void {
  if (state.flatten !== null && state.flatten.phase !== "paused") {
    throw new Error("flatten mode is already active");
  }
  assertProtocolPrice(options.limitPrice, "flatten price limit");
  assertProtocolSize(options.maxSize, "flatten maximum size");
  persistPause?.();

  state.flatten = { ...options, epoch: state.epoch, phase: "draining", nextAttemptAt: 0 };
  queue.publish({ type: "flatten-changed" });
}

export function initializePeriodLength(state: RuntimeState, assetId: bigint): void {
  const { periodLength } = decodeAssetId(assetId);

  if (!Number.isSafeInteger(periodLength) || periodLength <= 0) {
    throw new Error(`asset ${assetId} has invalid periodLength: ${periodLength}`);
  }

  if (state.periodLength !== null && state.periodLength !== periodLength) {
    throw new Error(`asset periodLength changed from ${state.periodLength} to ${periodLength}`);
  }

  state.periodLength = periodLength;
  state.oracle.symbolId = getSymbolIdFromAssetId(assetId);
}

export const STATE = createInitialState();
