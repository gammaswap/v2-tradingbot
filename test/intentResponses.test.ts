import {
  registerOwnOrder,
  prepareOwnOrder,
  finishIntentSubmission,
} from "../src/runtime/ownOrders.js";
import { describe, expect, it } from "vitest";
import { HttpResponseError } from "@gammaswap/v2-exchange-sdk";
import { ORDER_INTENTS } from "../src/runtime/orderIntent.js";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import { canTradeCurrentAsset } from "../src/runtime/tradingGuards.js";
import {
  handleCancelReplaceResponse,
  handleCancelResponse,
  handleOrderExpiryError,
  handleOrderRejectionError,
  handlePlaceOrderResponse,
} from "../src/runtime/intentResponses.js";

function place(slot: string) {
  return ORDER_INTENTS.getOrCreate({
    kind: "place",
    assetId: "response-test",
    epoch: 1n,
    slot,
    side: "buy",
    price: 400_000,
    size: 1_000_000,
  });
}

describe("intent response handling", () => {
  it.each(["place", "cancel", "cancel-replace"] as const)(
    "ignores late %s responses after completion and reuse of the same intent ID",
    (kind) => {
      const bot = createBotContext({ ASSET_ID: "1", ORDER_FAILURE_COOLDOWN_MS: 5000 });
      bot.state.epoch = 3n;
      const input = {
        kind,
        assetId: "1",
        epoch: 3n,
        slot: "bid",
        side: "buy" as const,
        price: 400_000,
        size: 1_000_000,
        targetOrderHash: "old-order",
      };
      runWithBotContext(bot, () => {
        const manager = bot.orderIntents;
        const old = manager.getOrCreate(input);
        const outcome = kind === "cancel" ? "cancel-succeeded" : "order-filled";
        manager.markAttempted(old);
        manager.markCompleted(old, outcome);
        // A transport error arriving even before slot reuse must not revive the intent.
        manager.markUnknown(old);
        expect(manager.getOutstanding()).toEqual([]);

        const current = manager.getOrCreate(input);
        expect(current.intentId).toBe(old.intentId);
        expect(current.nonce).not.toBe(old.nonce);
        if (kind === "place") {
          handlePlaceOrderResponse(old, { data: { status: "ACCEPTED" } });
          handlePlaceOrderResponse(old, { data: { status: "REJECTED", reason: "MARKET_EXPIRED" } });
        } else if (kind === "cancel") {
          handleCancelResponse(old, { data: { status: "CANCELLED" } });
        } else {
          handleCancelReplaceResponse(old, {
            data: { status: "REPLACEMENT_FAILED", reason: "MARKET_EXPIRED" },
          });
        }
        handleOrderExpiryError(
          old,
          new HttpResponseError(400, "Bad Request", { error: "EPOCH_EXPIRING" }),
        );
        manager.markUnknown(old);
        expect(manager.getOutstanding()).toEqual([current]);
        expect(current.status).toBe("reserved");
        expect(old.status).toBe("completed");
        expect(old.outcome).toBe(outcome);
        expect(bot.state.expiredEpoch).toBeNull();
        expect(bot.state.aggressionBlockedEpoch).toBeNull();
        expect(
          bot.quoteCooldowns.isCoolingDown({ assetId: "1", epoch: 3n, quoteSlot: "bid" }),
        ).toBe(false);
      });
    },
  );

  it("preserves a confirmed intent when a timeout or rejection arrives", () => {
    const intent = place("already-confirmed");
    ORDER_INTENTS.markAccepted(intent, "confirmed");
    ORDER_INTENTS.markUnknown(intent);
    handlePlaceOrderResponse(intent, { data: { status: "REJECTED" } });
    expect(intent.status).toBe("accepted");
    expect(intent.requestHash).toBe("confirmed");
    expect(ORDER_INTENTS.canAttempt(intent)).toBe(false);
    ORDER_INTENTS.markCompleted(intent);
  });

  it("completes accepted new-order submissions without requiring a fill", () => {
    const intent = place("accepted");

    handlePlaceOrderResponse(intent, {
      request: { orderHash: "0xaccepted" },
      data: { status: "ACCEPTED" },
    });

    expect(intent.status).toBe("completed");
    expect(intent.outcome).toBe("order-accepted");
  });

  it("completes cancellations when the target is already gone", () => {
    const intent = ORDER_INTENTS.getOrCreate({
      kind: "cancel",
      assetId: "response-test",
      epoch: 1n,
      slot: "cancel-failed",
      targetOrderHash: "0xcancel-failed",
    });

    handleCancelResponse(intent, { data: { status: "CANCEL_FAILED" } });

    expect(intent.status).toBe("completed");
    expect(intent.outcome).toBe("cancel-already-completed");
  });

  it("completes a successful cancel-replace", () => {
    const intent = ORDER_INTENTS.getOrCreate({
      kind: "cancel-replace",
      assetId: "response-test",
      epoch: 1n,
      slot: "replace-success",
      targetOrderHash: "0xold",
      side: "sell",
      price: 600_000,
      size: 1_000_000,
    });

    handleCancelReplaceResponse(intent, {
      request: { orderHash: "0xreplace" },
      data: { status: "SUCCESS" },
    });

    expect(intent.status).toBe("completed");
    expect(intent.outcome).toBe("cancel-replace-succeeded");
  });

  it("records a committed cancel when the replacement fails", () => {
    const intent = ORDER_INTENTS.getOrCreate({
      kind: "cancel-replace",
      assetId: "response-test",
      epoch: 1n,
      slot: "replace-failed",
      targetOrderHash: "0xold-2",
      side: "sell",
      price: 600_000,
      size: 1_000_000,
    });

    handleCancelReplaceResponse(intent, {
      data: { status: "CANCEL_COMMITTED_REPLACEMENT_FAILED" },
    });

    expect(intent.status).toBe("completed");
    expect(intent.outcome).toBe("cancel-succeeded-replacement-failed");
  });
});

describe("order expiry rejection handling", () => {
  function context() {
    const bot = createBotContext({ ASSET_ID: "1" });
    bot.state.epoch = 3n;
    bot.state.asset = {
      assetId: 1n,
      epoch: 3n,
      registered: true,
      expiration: BigInt(Math.floor(Date.now() / 1_000)) + 900n,
      assetType: 2n,
      strikePrice: 500_000n,
      resolutionPrice: 0n,
      isResolved: false,
      ledger: "ledger",
    };
    return bot;
  }

  it.each(["MARKET_EXPIRED", "EPOCH_EXPIRING"])(
    "completes an explicitly rejected request with %s and applies the correct block",
    (reason) => {
      const bot = context();
      const intent = bot.orderIntents.getOrCreate({
        kind: "place",
        assetId: "1",
        epoch: 3n,
        slot: "expiry",
        side: "buy",
        price: 400_000,
        size: 1_000_000,
      });

      runWithBotContext(bot, () => {
        expect(
          handleOrderExpiryError(
            intent,
            new HttpResponseError(400, "Bad Request", { error: reason }),
          ),
        ).toBe(true);
      });

      expect(intent.status).toBe("completed");
      expect(bot.orderIntents.getOutstanding()).toEqual([]);
      expect(bot.state.expiredEpoch).toBe(reason === "MARKET_EXPIRED" ? 3n : null);
      expect(bot.state.aggressionBlockedEpoch).toBe(reason === "EPOCH_EXPIRING" ? 3n : null);
      expect(canTradeCurrentAsset(bot.state)).toBe(reason === "EPOCH_EXPIRING");
    },
  );

  it.each([
    new Error("network timeout"),
    new HttpResponseError(429, "Too Many Requests", { error: "MARKET_EXPIRED" }),
    new HttpResponseError(500, "Internal Error", { error: "MARKET_EXPIRED" }),
    new HttpResponseError(400, "Bad Request", { error: "INVALID_SIZE" }),
  ])("does not classify an ambiguous or unrelated failure as expiry: %s", (error) => {
    const bot = context();
    const intent = bot.orderIntents.getOrCreate({
      kind: "place",
      assetId: "1",
      epoch: 3n,
      slot: "unknown",
      side: "buy",
      price: 400_000,
      size: 1_000_000,
    });
    runWithBotContext(bot, () => {
      expect(handleOrderExpiryError(intent, error)).toBe(false);
    });
    expect(intent.status).toBe("reserved");
    expect(bot.state.expiredEpoch).toBeNull();
    expect(bot.state.aggressionBlockedEpoch).toBeNull();
  });

  it("leaves ordinary cancellations retryable on an unexpected expiry error", () => {
    const bot = context();
    const intent = bot.orderIntents.getOrCreate({
      kind: "cancel",
      assetId: "1",
      epoch: 3n,
      slot: "cancel",
      targetOrderHash: "old",
    });
    runWithBotContext(bot, () => {
      expect(
        handleOrderExpiryError(
          intent,
          new HttpResponseError(400, "Bad Request", { error: "MARKET_EXPIRED" }),
        ),
      ).toBe(false);
    });
    expect(intent.status).toBe("reserved");
    expect(bot.state.expiredEpoch).toBeNull();
  });

  it("does not apply an old epoch's rejection to the new epoch", () => {
    const bot = context();
    const intent = bot.orderIntents.getOrCreate({
      kind: "place",
      assetId: "1",
      epoch: 2n,
      slot: "old",
      side: "buy",
      price: 400_000,
      size: 1_000_000,
    });
    runWithBotContext(bot, () => {
      expect(
        handleOrderExpiryError(
          intent,
          new HttpResponseError(400, "Bad Request", { error: "MARKET_EXPIRED" }),
        ),
      ).toBe(true);
    });
    expect(intent.status).toBe("completed");
    expect(bot.state.expiredEpoch).toBeNull();
  });

  it("handles expiry in a structured rejection response", () => {
    const bot = context();
    const intent = bot.orderIntents.getOrCreate({
      kind: "place",
      assetId: "1",
      epoch: 3n,
      slot: "structured",
      side: "buy",
      price: 400_000,
      size: 1_000_000,
    });
    runWithBotContext(bot, () => {
      handlePlaceOrderResponse(intent, { data: { status: "REJECTED", reason: "MARKET_EXPIRED" } });
    });
    expect(intent.status).toBe("completed");
    expect(bot.state.expiredEpoch).toBe(3n);
  });
});

describe("HTTP submission rejection", () => {
  it.each([1, 2])("handles a rejected replacement after %s attempt(s)", (attempts) => {
    const bot = createBotContext({ ASSET_ID: "1" });
    bot.state.epoch = 3n;
    runWithBotContext(bot, () => {
      registerOwnOrder({
        id: "original",
        account: "me",
        epoch: 3n,
        side: "sell",
        price: 675_000,
        size: 1_000_000,
        time: 1,
      });
      const intent = bot.orderIntents.getOrCreate({
        kind: "cancel-replace",
        assetId: "1",
        epoch: 3n,
        slot: "sell:668000",
        targetOrderHash: "original",
        side: "sell",
        price: 668_000,
        size: 1_000_000,
      });
      for (let i = 0; i < attempts; i++) bot.orderIntents.markAttempted(intent);
      prepareOwnOrder(intent, "replacement");
      const handled = handleOrderRejectionError(
        intent,
        new HttpResponseError(400, "Bad Request", { error: "INVALID_SIZE" }),
      );
      expect(handled).toBe(attempts === 1);
      if (!handled) bot.orderIntents.markUnknown(intent);
      finishIntentSubmission(intent);
      expect(bot.state.ownOrders.orders.has("original")).toBe(true);
      expect(bot.state.ownOrders.orders.has("replacement")).toBe(attempts > 1);
      expect(bot.orderIntents.getOutstanding()).toEqual(attempts === 1 ? [] : [intent]);
      expect(
        bot.quoteCooldowns.isCoolingDown({
          assetId: "1",
          epoch: 3n,
          quoteSlot: "sell:668000",
        }),
      ).toBe(attempts === 1);
    });
  });

  it.each([
    new Error("timeout"),
    new HttpResponseError(429, "Too Many Requests", { error: "RATE_LIMITED" }),
    new HttpResponseError(500, "Internal Error", { error: "INTERNAL_ERROR" }),
    new HttpResponseError(404, "Not Found", { error: "CANCEL_REPLACE_NOT_FOUND" }),
    new HttpResponseError(400, "Bad Request", {}),
  ])("preserves ambiguous submission protection for %s", (error) => {
    const bot = createBotContext({ ASSET_ID: "1" });
    runWithBotContext(bot, () => {
      const intent = bot.orderIntents.getOrCreate({
        kind: "place",
        assetId: "1",
        epoch: 1n,
        slot: "ambiguous",
        side: "buy",
        price: 400_000,
        size: 1_000_000,
      });
      bot.orderIntents.markAttempted(intent);
      expect(handleOrderRejectionError(intent, error)).toBe(false);
      expect(bot.orderIntents.getOutstanding()).toEqual([intent]);
    });
  });
});
