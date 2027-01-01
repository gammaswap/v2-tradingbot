import { NonceManager, TimeInForce, type OrderStatusResponse } from "@gammaswap/v2-exchange-sdk";

export const FLATTEN_ORDER_SLOT = "flatten-close";

export type IntentStatus =
  "reserved" | "attempted" | "accepted" | "unknown" | "rejected" | "completed" | "unfulfillable";

export type IntentOutcome =
  | "order-accepted"
  | "order-filled"
  | "order-partially-filled"
  | "order-cancelled"
  | "order-rejected"
  | "cancel-succeeded"
  | "cancel-already-completed"
  | "cancel-not-committed"
  | "replacement-failed"
  | "cancel-failed"
  | "cancel-replace-succeeded"
  | "cancel-succeeded-replacement-failed";

type IntentBase = { assetId: string; epoch: bigint; slot: string };

export type PlaceOrderIntentInput = IntentBase & {
  kind: "place";
  side: "buy" | "sell";
  price: number;
  size: number;
  timeInForce?: 0n | 1n | 2n | 3n;
};

export type CancelOrderIntentInput = IntentBase & {
  kind: "cancel";
  targetOrderHash: string;
};

export type CancelReplaceIntentInput = IntentBase & {
  kind: "cancel-replace";
  targetOrderHash: string;
  side: "buy" | "sell";
  price: number;
  size: number;
  timeInForce?: 0n | 1n | 2n | 3n;
};

export type OrderIntentInput =
  PlaceOrderIntentInput | CancelOrderIntentInput | CancelReplaceIntentInput;

export type TrackedOrderIntent = OrderIntentInput & {
  intentId: string;
  nonce: bigint;
  status: IntentStatus;
  attempts: number;
  lastAttemptAt: number | null;
  expectedOrderHash: string | null;
  requestHash: string | null;
  nextRetryAt: number;
  nextRecoveryAt: number;
  recoveryStatus: OrderStatusResponse | null;
  outcome?: IntentOutcome;
  replacementNonce?: bigint;
};

export type OrderIntentStore = {
  get(intentId: string): TrackedOrderIntent | undefined;
  set(intent: TrackedOrderIntent): void;
  all(): TrackedOrderIntent[];
};

export class InMemoryOrderIntentStore implements OrderIntentStore {
  private readonly intents = new Map<string, TrackedOrderIntent>();

  get(intentId: string): TrackedOrderIntent | undefined {
    return this.intents.get(intentId);
  }
  set(intent: TrackedOrderIntent): void {
    if (["completed", "rejected", "unfulfillable"].includes(intent.status)) {
      this.intents.delete(intent.intentId);
      return;
    }

    this.intents.set(intent.intentId, intent);
  }
  all(): TrackedOrderIntent[] {
    return [...this.intents.values()];
  }
}

export class OrderIntentManager {
  constructor(
    private readonly store: OrderIntentStore = new InMemoryOrderIntentStore(),
    private readonly nonceManager = new NonceManager(),
  ) {}

  nextNonce(): bigint {
    return this.nonceManager.next();
  }

  getOrCreate(input: OrderIntentInput): TrackedOrderIntent {
    const normalized = normalizeIntentInput(input);
    const intentId = makeOrderIntentId(normalized);
    const existing = this.store.get(intentId);
    if (existing && !["completed", "rejected", "unfulfillable"].includes(existing.status))
      return existing;

    const intent = {
      ...normalized,
      intentId,
      nonce: this.nonceManager.next(),
      status: "reserved" as const,
      attempts: 0,
      lastAttemptAt: null,
      expectedOrderHash: null,
      requestHash: null,
      nextRetryAt: 0,
      nextRecoveryAt: 0,
      recoveryStatus: null,
      replacementNonce: normalized.kind === "cancel-replace" ? this.nonceManager.next() : undefined,
    } as TrackedOrderIntent;
    this.store.set(intent);
    return intent;
  }

  getOutstanding(kind?: TrackedOrderIntent["kind"]): TrackedOrderIntent[] {
    return this.store
      .all()
      .filter(
        (intent) =>
          (kind == null || intent.kind === kind) &&
          !["completed", "rejected", "unfulfillable"].includes(intent.status),
      );
  }

  private isCurrent(intent: TrackedOrderIntent): boolean {
    // A later submission can reuse the same logical ID with a new nonce.
    return this.store.get(intent.intentId) === intent;
  }

  awaitsConfirmation(intent: TrackedOrderIntent): boolean {
    return this.isCurrent(intent) && intent.status !== "accepted";
  }

  canAttempt(intent: TrackedOrderIntent, now = Date.now()): boolean {
    return (
      intent.status !== "unknown" && this.awaitsConfirmation(intent) && now >= intent.nextRetryAt
    );
  }

  markAttempted(intent: TrackedOrderIntent): void {
    if (!this.awaitsConfirmation(intent)) return;
    intent.status = "attempted";
    intent.attempts += 1;
    const now = Date.now();
    intent.lastAttemptAt = now;
    const retryDelayMs = Math.min(30_000, 1_000 * 2 ** Math.max(0, intent.attempts - 1));
    intent.nextRetryAt = now + retryDelayMs;
    this.store.set(intent);
  }

  markAccepted(intent: TrackedOrderIntent, requestHash: string | null = null): void {
    if (!this.awaitsConfirmation(intent)) return;
    intent.status = "accepted";
    intent.requestHash = requestHash;
    this.store.set(intent);
  }

  markUnknown(intent: TrackedOrderIntent, requestHash: string | null = null): void {
    if (!this.awaitsConfirmation(intent)) return;
    if (intent.status !== "unknown") {
      intent.nextRecoveryAt = Date.now() + 1_000;
    }
    intent.status = "unknown";
    if (requestHash != null) intent.requestHash = requestHash;
    this.store.set(intent);
  }
  markCompleted(
    intent: TrackedOrderIntent,
    outcome?: IntentOutcome,
    requestHash: string | null = null,
  ): void {
    if (!this.isCurrent(intent)) return;
    intent.status = "completed";
    intent.outcome = outcome;
    if (requestHash != null) intent.requestHash = requestHash;
    this.store.set(intent);
  }
  markUnfulfillable(intent: TrackedOrderIntent): void {
    if (!this.isCurrent(intent)) return;
    intent.status = "unfulfillable";
    this.store.set(intent);
  }
}

function normalizeIntentInput(input: OrderIntentInput): OrderIntentInput {
  if (input.kind === "cancel") return input;
  return { ...input, timeInForce: input.timeInForce ?? TimeInForce.GTC };
}

export function makeOrderIntentId(input: OrderIntentInput): string {
  switch (input.kind) {
    case "place":
      return [
        input.kind,
        input.assetId,
        input.epoch.toString(),
        input.slot,
        input.side,
        input.price,
        input.size,
        (input.timeInForce ?? TimeInForce.GTC).toString(),
      ].join(":");
    case "cancel":
      return [input.kind, input.assetId, input.epoch.toString(), input.targetOrderHash].join(":");
    case "cancel-replace":
      return [
        input.kind,
        input.assetId,
        input.epoch.toString(),
        input.slot,
        input.targetOrderHash,
        input.side,
        input.price,
        input.size,
        (input.timeInForce ?? TimeInForce.GTC).toString(),
      ].join(":");
  }
}

export const ORDER_INTENTS = new OrderIntentManager();
