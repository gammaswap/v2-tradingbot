import { protocolValueToSafeNumber } from "../utils/protocolMath.js";
import type { BalanceSnapshot, PendingOrder } from "../utils/types.js";
import type { TrackedOrderIntent } from "./orderIntent.js";
import type { EpochOrderState, RuntimeState } from "./state.js";

export type BalanceTracking = {
  snapshot: { txId: bigint; balance: bigint } | null;
  // Trade events do not expose the fee-adjusted balance change.
  // A snapshot covering the highest outstanding fill also covers all earlier fills.
  requiredTxId: bigint;
  snapshotUsable: boolean;
  verified: boolean;
  orderRevision: number;
};

export function recordBalanceFill(tracking: BalanceTracking, txId: bigint | undefined): void {
  if (txId == null) {
    tracking.verified = false;
    tracking.snapshotUsable = false;
    return;
  }
  if (txId > tracking.requiredTxId && txId > (tracking.snapshot?.txId ?? 0n)) {
    tracking.verified = false;
    tracking.requiredTxId = txId;
  }
}

export function acceptBalanceSnapshot(tracking: BalanceTracking, balance: BalanceSnapshot): void {
  if (balance.txId == null) {
    tracking.verified = false;
    tracking.snapshotUsable = false;
    return;
  }
  if (tracking.snapshot && balance.txId < tracking.snapshot.txId) return;
  tracking.snapshot = { txId: balance.txId, balance: balance.balance };
  tracking.snapshotUsable = true;
  if (balance.txId >= tracking.requiredTxId) tracking.requiredTxId = 0n;
}

export function projectedBalance(tracking: BalanceTracking): bigint | null {
  if (!tracking.snapshotUsable || tracking.requiredTxId > 0n) return null;
  return tracking.snapshot?.balance ?? null;
}

export function applyBalanceSnapshot(state: RuntimeState, balance: BalanceSnapshot): boolean {
  const previous = state.balanceTracking.snapshot;
  if (balance.txId != null && previous && balance.txId < previous.txId) return false;
  const total = protocolValueToSafeNumber(balance.balance, "account balance");
  const available = protocolValueToSafeNumber(
    balance.balance - balance.pending,
    "available base balance",
  );
  acceptBalanceSnapshot(state.balanceTracking, balance);
  state.accountBalance = total;
  state.baseBal = available;
  return true;
}

const SCALE = 1_000_000n;

function reservedMargin(order: Pick<PendingOrder, "side" | "size" | "price">): bigint {
  const price = BigInt(order.price);
  const marginPrice = order.side === "buy" ? price : SCALE - price;
  // Match the relayer's ceiling division for each order before summing.
  return (BigInt(order.size) * marginPrice + SCALE - 1n) / SCALE;
}

function restingMargin(state: EpochOrderState): bigint {
  let total = 0n;
  for (const order of state.pending.values()) total += reservedMargin(order);
  return total;
}

export function confirmedReservations(state: RuntimeState): bigint {
  let confirmed = restingMargin(state);
  for (const settling of state.settlingEpochs.values()) {
    confirmed += restingMargin(settling.state);
  }

  return confirmed;
}

export function additionalMargin(
  order: Pick<PendingOrder, "side" | "size" | "price">,
  target?: PendingOrder,
): bigint {
  const extra = reservedMargin(order) - (target ? reservedMargin(target) : 0n);
  return extra > 0n ? extra : 0n;
}

export function orderReservations(
  state: RuntimeState,
  intents: readonly TrackedOrderIntent[],
): { confirmed: bigint; submitted: bigint } {
  const confirmed = confirmedReservations(state);
  let submitted = 0n;
  for (const intent of intents) {
    if (intent.kind === "cancel" || !intent.expectedOrderHash) continue;
    const epochState =
      intent.epoch === state.epoch ? state : state.settlingEpochs.get(intent.epoch)?.state;
    if (!epochState) continue;
    const tracked = epochState.ownOrders.orders.get(intent.expectedOrderHash);
    if (tracked?.status !== "submitted") continue;

    const target =
      intent.kind === "cancel-replace" ? epochState.pending.get(intent.targetOrderHash) : undefined;
    submitted += additionalMargin(tracked.order, target);
  }

  return { confirmed, submitted };
}

export function publishLocalBalance(
  state: RuntimeState,
  intents: readonly TrackedOrderIntent[],
): boolean {
  if (!state.balanceTracking.verified) return false;
  const total = projectedBalance(state.balanceTracking);
  if (total == null) return false;
  const { confirmed, submitted } = orderReservations(state, intents);
  const available = total - confirmed - submitted;
  if (available < 0n) return false;
  state.accountBalance = protocolValueToSafeNumber(total, "account balance");
  state.baseBal = protocolValueToSafeNumber(available, "available base balance");
  return true;
}
