import { FLATTEN_ORDER_SLOT, type TrackedOrderIntent, type IntentOutcome } from "./orderIntent.js";
import { HttpResponseError } from "@gammaswap/v2-exchange-sdk";
import {
  RUNTIME_ORDER_INTENTS as ORDER_INTENTS,
  RUNTIME_QUOTE_COOLDOWNS as QUOTE_COOLDOWNS,
  RUNTIME_STATE as STATE,
} from "./context.js";

type ApiResponse = {
  request?: { orderHash?: string };
  data?: any;
};

function requestHash(response: ApiResponse): string | null {
  return response.request?.orderHash ?? null;
}

function noteOrderExpiry(intent: TrackedOrderIntent, reason: unknown): boolean {
  if (reason !== "MARKET_EXPIRED" && reason !== "EPOCH_EXPIRING") return false;
  if (intent.epoch === STATE.epoch) {
    if (reason === "MARKET_EXPIRED") {
      STATE.expiredEpoch = intent.epoch;
    } else {
      STATE.aggressionBlockedEpoch = intent.epoch;
    }
  }
  return true;
}

export function handleOrderExpiryError(intent: TrackedOrderIntent, error: unknown): boolean {
  if (
    !ORDER_INTENTS.awaitsConfirmation(intent) ||
    intent.kind === "cancel" ||
    !(error instanceof HttpResponseError) ||
    error.status !== 400 ||
    typeof error.data !== "object" ||
    error.data === null
  ) {
    return false;
  }
  const reason = (error.data as Record<string, unknown>).error;
  if (!noteOrderExpiry(intent, reason)) return false;
  ORDER_INTENTS.markCompleted(
    intent,
    intent.kind === "place" ? "order-rejected" : "replacement-failed",
  );
  return true;
}

export function handleOrderRejectionError(intent: TrackedOrderIntent, error: unknown): boolean {
  if (handleOrderExpiryError(intent, error)) return true;

  if (
    !ORDER_INTENTS.awaitsConfirmation(intent) ||
    intent.kind === "cancel" ||
    !(error instanceof HttpResponseError) ||
    error.status !== 400 ||
    typeof error.data !== "object" ||
    error.data === null
  ) {
    return false;
  }

  const reason = (error.data as Record<string, unknown>).error;
  if (typeof reason !== "string" || reason.length === 0) return false;

  // A rejection on a retry cannot settle an earlier ambiguous submission.
  if (intent.attempts > 1) return false;

  ORDER_INTENTS.markCompleted(
    intent,
    intent.kind === "place" ? "order-rejected" : "replacement-failed",
  );
  startQuoteCooldown(intent, `submission rejected: ${reason}`);
  return true;
}

function startQuoteCooldown(intent: TrackedOrderIntent, reason: string): void {
  QUOTE_COOLDOWNS.start(
    {
      assetId: intent.assetId,
      epoch: intent.epoch,
      quoteSlot: intent.slot,
    },
    reason,
  );
}

export function handlePlaceOrderResponse(intent: TrackedOrderIntent, response: ApiResponse): void {
  if (!ORDER_INTENTS.awaitsConfirmation(intent)) return;
  const status = response.data?.status;
  if (
    intent.slot === FLATTEN_ORDER_SLOT &&
    status !== "FILLED" &&
    status !== "CANCELLED" &&
    status !== "REJECTED"
  ) {
    // An acknowledgement or partial-fill response can arrive before the final fills are visible.
    ORDER_INTENTS.markUnknown(intent, requestHash(response));
    return;
  }
  const outcomes: Record<string, IntentOutcome> = {
    ACCEPTED: "order-accepted",
    FILLED: "order-filled",
    PARTIALLY_FILLED: "order-partially-filled",
    CANCELLED: "order-cancelled",
    REJECTED: "order-rejected",
  };
  const outcome = outcomes[status];
  if (outcome != null) {
    if (intent.expectedOrderHash && outcome !== "order-rejected") {
      ORDER_INTENTS.markAccepted(intent, requestHash(response));
      return;
    }
    ORDER_INTENTS.markCompleted(intent, outcome, requestHash(response));
    if (outcome === "order-rejected") {
      noteOrderExpiry(intent, response.data?.reason);
      startQuoteCooldown(intent, `new order rejected: ${response.data?.reason ?? "unknown"}`);
    }
  } else {
    ORDER_INTENTS.markUnknown(intent, requestHash(response));
  }
}

export function handleCancelResponse(intent: TrackedOrderIntent, response: ApiResponse): void {
  if (!ORDER_INTENTS.awaitsConfirmation(intent)) return;
  const status = response.data?.status;
  if (status === "CANCELLED") {
    ORDER_INTENTS.markAccepted(intent, requestHash(response));
  } else if (status === "CANCEL_FAILED") {
    // The target order is already gone, so the cancellation goal is
    // complete even though this request did not cancel it.
    ORDER_INTENTS.markCompleted(intent, "cancel-already-completed", requestHash(response));
  } else if (status === "CANCEL_NOT_COMMITTED") {
    ORDER_INTENTS.markCompleted(intent, "cancel-not-committed", requestHash(response));
  } else {
    // The target may still be pending, so retain the intent for a
    // backoff-controlled retry and pending-order verification.
    ORDER_INTENTS.markUnknown(intent, requestHash(response));
  }
}

export function handleCancelReplaceResponse(
  intent: TrackedOrderIntent,
  response: ApiResponse,
): void {
  if (!ORDER_INTENTS.awaitsConfirmation(intent)) return;
  const data = response.data ?? {};
  const status = data.status;
  const cancelStatus = data.cancel?.status;
  const hash = requestHash(response);
  noteOrderExpiry(intent, data.replacement?.reason ?? data.reason);

  if (status === "SUCCESS") {
    if (intent.expectedOrderHash) ORDER_INTENTS.markAccepted(intent, hash);
    else ORDER_INTENTS.markCompleted(intent, "cancel-replace-succeeded", hash);
  } else if (status === "CANCEL_FAILED") {
    ORDER_INTENTS.markCompleted(intent, "cancel-already-completed", hash);
  } else if (status === "CANCEL_NOT_COMMITTED") {
    ORDER_INTENTS.markCompleted(intent, "cancel-not-committed", hash);
  } else if (
    status === "CANCEL_COMMITTED_REPLACEMENT_FAILED" ||
    (status === "REPLACEMENT_FAILED" && cancelStatus === "CANCELLED")
  ) {
    // The old order is gone; the next quote pass can create a new
    // replacement intent using the current desired price and size.
    ORDER_INTENTS.markCompleted(intent, "cancel-succeeded-replacement-failed", hash);
    startQuoteCooldown(
      intent,
      `replacement failed: ${data.replacement?.reason ?? data.reason ?? "unknown"}`,
    );
  } else if (status === "REPLACEMENT_FAILED") {
    ORDER_INTENTS.markCompleted(intent, "replacement-failed", hash);
    startQuoteCooldown(
      intent,
      `replacement failed: ${data.replacement?.reason ?? data.reason ?? "unknown"}`,
    );
  } else {
    ORDER_INTENTS.markUnknown(intent, hash);
  }
}
