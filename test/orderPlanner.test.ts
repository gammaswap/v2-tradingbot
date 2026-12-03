import { describe, expect, it } from "vitest";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import { planOrders } from "../src/runtime/orderPlanner.js";
import type { PendingOrder } from "../src/utils/types.js";

function order(id: string, side: "buy" | "sell", price = 400_000): PendingOrder {
  return {
    id,
    side,
    price,
    size: 1_000_000,
    time: 1,
    account: "0xaccount",
    epoch: 1n,
  };
}

describe("order planning", () => {
  it("creates new orders when no orders exist", () => {
    const result = planOrders([], [400_000, 450_000], [1_000_000, 1_000_000], "buy", 10_000_000);

    expect(result.newOrders).toHaveLength(2);
    expect(result.newOrders.every((item) => item.side === "buy")).toBe(true);
  });

  it("cancels excess existing orders", () => {
    const result = planOrders(
      [order("one", "buy"), order("two", "buy")],
      [400_000],
      [1_000_000],
      "buy",
      10_000_000,
    );

    expect(result.cancels).toEqual(["two"]);
  });

  it("creates a cancel-replace when the target materially changes", () => {
    const result = planOrders(
      [order("one", "buy", 400_000)],
      [500_000],
      [1_000_000],
      "buy",
      10_000_000,
    );

    expect(result.cancelReplaces).toEqual([
      {
        price: 500_000,
        size: 1_000_000,
        side: "buy",
        cancelId: "one",
        quoteSlot: "buy:500000",
      },
    ]);
  });

  it.each([
    [391_000, 0],
    [409_000, 0],
    [390_000, 1],
    [410_000, 1],
  ])("plans %i as a target with %i replacements", (target, count) => {
    const result = planOrders([order("one", "buy")], [target], [1_000_000], "buy", 10_000_000);
    expect(result.cancelReplaces).toHaveLength(count);
  });

  it("uses the bot's configured two-cent threshold", () => {
    runWithBotContext(createBotContext({ QUOTE_REPRICE_TICKS: 20 }), () => {
      const resting = [order("one", "buy")];
      expect(
        planOrders(resting, [419_000], [1_000_000], "buy", 10_000_000).cancelReplaces,
      ).toHaveLength(0);
      expect(
        planOrders(resting, [420_000], [1_000_000], "buy", 10_000_000).cancelReplaces,
      ).toHaveLength(1);
    });
  });

  it.each([
    [undefined, 40, 0],
    [undefined, 39, 1],
    [20, 69, 0],
    [20, 70, 1],
  ] as const)("uses size threshold %s for target %i", (units, target, count) => {
    const context = createBotContext(units === undefined ? {} : { QUOTE_RESIZE_UNITS: units });
    runWithBotContext(context, () => {
      const resting = { ...order("one", "buy"), size: 50_000_000 };
      const plan = planOrders([resting], [resting.price], [target * 1_000_000], "buy", 100_000_000);
      expect(plan.cancelReplaces).toHaveLength(count);
    });
  });

  it("uses sell-side margin when adding sell orders", () => {
    const result = planOrders([], [800_000], [1_000_000], "sell", 300_000);

    expect(result.newOrders).toEqual([
      {
        price: 800_000,
        size: 1_000_000,
        side: "sell",
        quoteSlot: "sell:800000",
      },
    ]);
  });

  it("rounds planned sizes up to whole-unit lots", () => {
    const result = planOrders([], [400_000], [1_234_567], "buy", 10_000_000);

    expect(result.newOrders[0]?.size).toBe(2_000_000);
  });

  it.each(["buy", "sell"] as const)("rounds %s sizes down to affordable whole units", (side) => {
    const result = planOrders([], [500_000], [2_000_000], side, 750_000);

    expect(result.newOrders[0]?.size).toBe(1_000_000);
  });

  it.each(["buy", "sell"] as const)(
    "skips %s orders when collateral cannot fund one unit",
    (side) => {
      const result = planOrders([], [500_000], [1_000_000], side, 499_999);

      expect(result.newOrders).toEqual([]);
    },
  );
});
