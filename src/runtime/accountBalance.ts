import type { PendingOrder } from "../utils/types.js";
import type { TrackedOrderIntent } from "./orderIntent.js";
import type { EpochOrderState, RuntimeState } from "./state.js";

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

export function orderReservations(
  state: RuntimeState,
  intents: readonly TrackedOrderIntent[],
): { confirmed: bigint; submitted: bigint } {
  let confirmed = restingMargin(state);
  for (const settling of state.settlingEpochs.values()) {
    confirmed += restingMargin(settling.state);
  }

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
    const extra = reservedMargin(tracked.order) - (target ? reservedMargin(target) : 0n);
    if (extra > 0n) submitted += extra;
  }

  return { confirmed, submitted };
}
