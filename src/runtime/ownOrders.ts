import { recordBalanceFill } from "./accountBalance.js";
import type { WebSocketMarketUpdate } from "@gammaswap/v2-exchange-sdk";
import type { ApiPendingResponse, PendingOrder } from "../utils/types.js";
import { protocolValueToSafeNumber } from "../utils/protocolMath.js";
import { getOrderKey } from "../utils/utils.js";
import { isEpochResolved } from "./tradingGuards.js";
import type { EpochOrderState } from "./state.js";
import { FLATTEN_ORDER_SLOT, type TrackedOrderIntent } from "./orderIntent.js";
import {
  RUNTIME_ORDER_INTENTS as INTENTS,
  RUNTIME_CFG as CFG,
  RUNTIME_STATE as STATE,
} from "./context.js";

export type TrackedOwnOrder = {
  order: PendingOrder;
  status: "submitted" | "open" | "filled" | "cancelled" | "closed";
  seqId: bigint | null;
  submissionPending: boolean;
};

export type OwnOrderTrackingState = {
  epoch: bigint | null;
  // Order quantities have their own boundary, independent of inventorySeq.
  seqId: bigint | null;
  orders: Map<string, TrackedOwnOrder>;
};

export type OwnOrderUpdateResult = {
  order: TrackedOwnOrder;
  changed: boolean;
  needsReconciliation: boolean;
};

/** Resolution guarantees no resting orders; it does not establish how an unknown placement ended. */
export function resolveOwnOrderEpoch(state: EpochOrderState = STATE): void {
  const epoch = state.epoch;
  STATE.balanceTracking.orderRevision++;
  STATE.balanceTracking.verified = false;
  state.resolvedEpoch = epoch;
  state.pending.clear();
  state.pendingBuys.clear();
  state.pendingSells.clear();
  state.ownOrders.orders.clear();
  for (const intent of INTENTS.getOutstanding()) {
    if (intent.epoch !== epoch || intent.assetId !== CFG.ASSET_ID) continue;
    if (intent.kind === "cancel") INTENTS.markCompleted(intent, "cancel-already-completed");
    else INTENTS.markUnfulfillable(intent);
  }
}

function currentTracking(state: EpochOrderState = STATE): OwnOrderTrackingState {
  const tracking = state.ownOrders;
  if (tracking.epoch !== state.epoch) {
    tracking.epoch = state.epoch;
    tracking.seqId = null;
    tracking.orders.clear();
    state.pending.clear();
    state.pendingBuys.clear();
    state.pendingSells.clear();
  }
  return tracking;
}

function isClosed(order: TrackedOwnOrder): boolean {
  return order.status !== "submitted" && order.status !== "open";
}

function removePendingOrder(id: string, state: EpochOrderState): void {
  const previous = state.pending.get(id);
  if (!previous) return;
  const tree = previous.side === "buy" ? state.pendingBuys : state.pendingSells;
  tree.delete(getOrderKey(previous));
  state.pending.delete(id);
}

function publishPendingOrder(tracked: TrackedOwnOrder, state: EpochOrderState): void {
  const order = tracked.order;
  removePendingOrder(order.id, state);
  if (tracked.status !== "open") return;
  state.pending.set(order.id, order);
  const tree = order.side === "buy" ? state.pendingBuys : state.pendingSells;
  tree.set(getOrderKey(order), order);
}

/** Register the deterministic hash before POST, without assuming the order was accepted. */
export function registerOwnOrder(order: PendingOrder): TrackedOwnOrder | null {
  if (order.epoch !== STATE.epoch || isEpochResolved(STATE, order.epoch)) return null;
  const tracking = currentTracking();
  const existing = tracking.orders.get(order.id);
  if (existing) {
    // A retry of the same signed order must not reset fills or terminal state.
    existing.submissionPending = true;
    return existing;
  }
  const tracked: TrackedOwnOrder = {
    order: { ...order },
    status: "submitted",
    seqId: null,
    submissionPending: true,
  };
  STATE.balanceTracking.orderRevision++;
  tracking.orders.set(order.id, tracked);
  return tracked;
}

export function prepareOwnOrder(intent: TrackedOrderIntent, hash: string): void {
  if (intent.kind === "cancel") return;
  intent.expectedOrderHash = hash;
  registerOwnOrder({
    id: hash,
    epoch: intent.epoch,
    account: STATE.account,
    side: intent.side,
    price: intent.price,
    size: intent.size,
    time: Date.now(),
  });
}

/** HTTP completion releases retention; it does not overwrite WebSocket order state. */
export function finishOwnOrderSubmission(orderId: string, rejected = false): void {
  const tracking = STATE.ownOrders;
  if (tracking.epoch !== STATE.epoch) return;
  const tracked = tracking.orders.get(orderId);
  if (!tracked) return;
  tracked.submissionPending = false;
  if (rejected && tracked.status === "submitted") {
    tracking.orders.delete(orderId);
    STATE.balanceTracking.orderRevision++;
  }
}

export function finishIntentSubmission(intent: TrackedOrderIntent): void {
  if (intent.epoch !== STATE.epoch || !intent.expectedOrderHash) return;
  const rejected =
    intent.outcome === "order-rejected" ||
    intent.outcome === "replacement-failed" ||
    intent.outcome === "cancel-succeeded-replacement-failed" ||
    intent.outcome === "cancel-not-committed" ||
    intent.outcome === "cancel-already-completed";
  finishOwnOrderSubmission(intent.expectedOrderHash, rejected);
}

/**
 * Consume ordered market events after stream continuity has been checked by the caller.
 * Return ownership even for snapshot-covered events: inventory has a separate boundary.
 * This component only maintains orders; the caller handles inventory and notifications.
 */
export function applyOwnOrderUpdate(
  update: WebSocketMarketUpdate,
  state: EpochOrderState = STATE,
): OwnOrderUpdateResult | null {
  if (
    update.assetId !== BigInt(CFG.ASSET_ID) ||
    update.epoch !== state.epoch ||
    update.type === "resolution"
  ) {
    return null;
  }
  const tracking = currentTracking(state);
  const id = update.type === "cancel" ? update.data.cancelId : update.data.orderId;
  const tracked = tracking.orders.get(id);
  if (!tracked) return null;

  const result: OwnOrderUpdateResult = {
    order: tracked,
    changed: false,
    needsReconciliation: update.type === "trade" && update.data.id == null,
  };
  if (tracking.seqId != null && update.seqId <= tracking.seqId) {
    if (tracked.status === "submitted") {
      // The event proves acceptance, and the newer order view already shows it absent.
      tracked.order = { ...tracked.order, size: 0 };
      STATE.balanceTracking.orderRevision++;
      tracked.status = "closed";
      tracked.seqId = tracking.seqId;
      return { ...result, changed: true };
    }
    return result;
  }
  if (isClosed(tracked)) return result;

  if (update.type === "order") {
    const size = protocolValueToSafeNumber(update.data.size, "own order size");
    if (size <= 0) return { ...result, needsReconciliation: true };
    tracked.order = {
      ...tracked.order,
      size,
      price: protocolValueToSafeNumber(update.data.price, "own order price"),
      time: protocolValueToSafeNumber(update.data.arrivalTime, "own order arrival time"),
    };
    tracked.status = "open";
  } else if (update.type === "trade") {
    const fill = protocolValueToSafeNumber(update.data.fill, "own order fill");
    if (fill <= 0 || fill > tracked.order.size) {
      return { ...result, needsReconciliation: true };
    }
    tracked.order = { ...tracked.order, size: tracked.order.size - fill };
    tracked.status = tracked.order.size > 0 ? "open" : "filled";
  } else {
    tracked.order = { ...tracked.order, size: 0 };
    tracked.status = "cancelled";
  }

  tracked.seqId = update.seqId;
  STATE.balanceTracking.orderRevision++;
  tracking.seqId = update.seqId;
  publishPendingOrder(tracked, state);
  return { ...result, changed: true };
}

/** Reconcile order quantities without allowing an older snapshot to undo newer events. */
export function reconcileOwnOrderSnapshot(
  snapshot: ApiPendingResponse,
  acknowledged: TrackedOrderIntent[] = [],
  state: EpochOrderState = STATE,
): boolean {
  if (snapshot.assetId !== BigInt(CFG.ASSET_ID) || snapshot.epoch !== state.epoch) {
    return false;
  }
  if (isEpochResolved(state, snapshot.epoch)) return true;
  const tracking = currentTracking(state);
  if (tracking.seqId != null && snapshot.seqId < tracking.seqId) return false;

  STATE.balanceTracking.orderRevision++;
  const present = new Set<string>();
  state.pending.clear();
  state.pendingBuys.clear();
  state.pendingSells.clear();
  for (const [orders, side] of [
    [snapshot.buys, "buy"],
    [snapshot.sells, "sell"],
  ] as const) {
    for (const order of orders) {
      const tracked = tracking.orders.get(order.id) ?? {
        order,
        status: "open",
        seqId: snapshot.seqId,
        submissionPending: false,
      };
      tracked.order = { ...order, side, epoch: snapshot.epoch };
      tracked.status = "open";
      tracked.seqId = snapshot.seqId;
      tracking.orders.set(order.id, tracked);
      present.add(order.id);
      publishPendingOrder(tracked, state);
    }
  }

  const acceptedBeforeSnapshot = new Set(acknowledged);
  const awaitingTargetClosure = new Set<string>();
  for (const intent of INTENTS.getOutstanding()) {
    const hash = intent.expectedOrderHash;
    if (intent.epoch !== snapshot.epoch || !hash) continue;
    // An uncertain flatten IOC needs a terminal update or receipt. Absence alone is ambiguous.
    // Saved receipts are applied only after the whole private refresh succeeds.
    if (
      intent.status === "unknown" &&
      (intent.recoveryStatus || intent.slot === FLATTEN_ORDER_SLOT)
    ) {
      awaitingTargetClosure.add(hash);
      continue;
    }
    if (!present.has(hash)) {
      // A request still in flight when the snapshot began may yet reach the exchange.
      const tracked = tracking.orders.get(hash);
      if (!acceptedBeforeSnapshot.has(intent) && (!tracked || tracked.status === "submitted"))
        continue;
      if (tracked?.status === "submitted") {
        tracked.status = "closed";
        tracked.order = { ...tracked.order, size: 0 };
        tracked.seqId = snapshot.seqId;
      }
    }
    if (intent.kind === "cancel-replace" && present.has(intent.targetOrderHash)) {
      awaitingTargetClosure.add(hash);
      continue;
    }
    INTENTS.markCompleted(
      intent,
      intent.kind === "cancel-replace" ? "cancel-replace-succeeded" : "order-accepted",
    );
  }
  for (const [id, tracked] of tracking.orders) {
    if (present.has(id)) continue;
    if (tracked.status === "open") {
      // Absence proves closure, but does not distinguish a fill from cancellation.
      tracked.order = { ...tracked.order, size: 0 };
      tracked.status = "closed";
      tracked.seqId = snapshot.seqId;
    }
    const inventory = state.inventorySeq;
    if (
      isClosed(tracked) &&
      !tracked.submissionPending &&
      !awaitingTargetClosure.has(id) &&
      tracked.seqId != null &&
      snapshot.seqId >= tracked.seqId &&
      inventory?.epoch === snapshot.epoch &&
      inventory.seqId >= tracked.seqId
    ) {
      // Both snapshots cover queued fills, and the submission no longer needs this identity.
      tracking.orders.delete(id);
    }
  }
  tracking.seqId = snapshot.seqId;
  return true;
}

/** Apply order and economic effects independently, since their snapshots can differ. */
export function processOwnMarketUpdate(
  update: WebSocketMarketUpdate,
  state: EpochOrderState = STATE,
): "ignored" | "changed" | "recover" {
  const result = applyOwnOrderUpdate(update, state);
  if (!result) return "ignored";
  if (update.type === "trade") recordBalanceFill(STATE.balanceTracking, update.data.id);
  const { order: tracked } = result;
  let changed = result.changed;
  const cursor = state.inventorySeq;
  if (
    result.needsReconciliation &&
    (update.type !== "trade" ||
      update.data.id != null ||
      !cursor ||
      cursor.epoch !== update.epoch ||
      update.seqId > cursor.seqId)
  )
    return "recover";
  if (update.type === "trade" && update.data.id != null && update.data.id > 0n) {
    if (!cursor || cursor.epoch !== update.epoch) return "recover";
    if (update.seqId > cursor.seqId) {
      const delta = tracked.order.side === "buy" ? update.data.fill : -update.data.fill;
      state.invBase = protocolValueToSafeNumber(
        BigInt(state.invBase) + delta,
        "inventory after fill",
      );
      state.inventorySeq = { epoch: update.epoch, seqId: update.seqId };
      state.lastTradeTime = Date.now();
      changed = true;
    }
  }
  for (const intent of INTENTS.getOutstanding()) {
    if (intent.epoch !== update.epoch) continue;
    if (intent.kind === "cancel-replace") {
      if (
        intent.expectedOrderHash !== tracked.order.id &&
        intent.targetOrderHash !== tracked.order.id
      )
        continue;
      const replacement =
        intent.expectedOrderHash && state.ownOrders.orders.get(intent.expectedOrderHash);
      if (
        replacement &&
        replacement.status !== "submitted" &&
        !state.pending.has(intent.targetOrderHash)
      )
        INTENTS.markCompleted(intent, "cancel-replace-succeeded");
    } else if (intent.expectedOrderHash === tracked.order.id && tracked.status !== "submitted") {
      if (tracked.status === "filled") INTENTS.markCompleted(intent, "order-filled");
      else if (tracked.status === "cancelled") INTENTS.markCompleted(intent, "order-cancelled");
      else if (intent.slot !== FLATTEN_ORDER_SLOT)
        INTENTS.markCompleted(
          intent,
          update.type === "trade" ? "order-partially-filled" : "order-accepted",
        );
    } else if (
      intent.kind === "cancel" &&
      intent.targetOrderHash === tracked.order.id &&
      isClosed(tracked)
    ) {
      INTENTS.markCompleted(intent, "cancel-already-completed");
    }
  }
  return changed ? "changed" : "ignored";
}
