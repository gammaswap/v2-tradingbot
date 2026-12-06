import { ZeroHash, type Wallet } from "ethers";
import { expect, it, vi } from "vitest";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import { recoverPrivateStream } from "../src/runtime/marketData.js";
import { RuntimeEventQueue } from "../src/runtime/events.js";
import { createLocalOrderBookState, installBookSnapshot } from "../src/runtime/orderbookReducer.js";
import { registerOwnOrder } from "../src/runtime/ownOrders.js";
import { SharpMoveProtection } from "../src/runtime/sharpMove.js";

const { cancel } = vi.hoisted(() => ({ cancel: vi.fn() }));
vi.mock("../src/api/api.js", () => ({ apiCancelOrder: cancel }));

const wallet = {} as Wallet;
function context() {
  const bot = createBotContext({
    IS_TAKER: false,
    QUOTE_SHARP_MOVE_TICKS: 30,
    QUOTE_REPRICE_TICKS: 10,
    QUOTE_RESUME_QUIET_MS: 1000,
  });
  bot.state.epoch = 2n;
  bot.state.makerQuoteReference = { epoch: 2n, price: 500_000 };
  return bot;
}

it("dispatches at the threshold, extends the pause and drains the outstanding POST on stop", async () => {
  const bot = context();
  await runWithBotContext(bot, async () => {
    let finish!: () => void;
    cancel.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ data: { status: "CANCELLED" } });
        }),
    );
    const protection = new SharpMoveProtection(wallet);
    protection.onFairValue(529_000);
    expect(cancel).not.toHaveBeenCalled();
    protection.onFairValue(530_000);
    expect(cancel).toHaveBeenCalledWith(wallet, 2n, ZeroHash, expect.any(BigInt));
    const pause = bot.state.sharpMovePause!;
    expect(pause.sweepInFlight).toBe(true);
    const clock = vi.spyOn(Date, "now").mockReturnValue(pause.quietUntil - 500);
    try {
      const deadline = pause.quietUntil;
      protection.onFairValue(539_000);
      expect(pause.quietUntil).toBe(deadline);
      protection.onFairValue(540_000);
      expect(pause.quietUntil).toBe(deadline + 500);
      expect(cancel).toHaveBeenCalledTimes(1);
      let stopped = false;
      const shutdown = protection.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);
      finish();
      await shutdown;
      expect(pause.sweepInFlight).toBe(false);
    } finally {
      clock.mockRestore();
    }
  });
});

it("retries a failed sweep without requiring another oracle update", async () => {
  const bot = context();
  await runWithBotContext(bot, async () => {
    cancel
      .mockResolvedValueOnce({ data: { status: "CANCEL_NOT_COMMITTED" } })
      .mockResolvedValueOnce({ data: { status: "CANCELLED" } });
    const protection = new SharpMoveProtection(wallet);
    try {
      protection.onFairValue(470_000);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2), { timeout: 2500 });
      expect(cancel.mock.calls[0][3]).not.toBe(cancel.mock.calls[1][3]);
      expect(bot.state.sharpMovePause?.needsSweep).toBe(false);
    } finally {
      await protection.stop();
    }
  });
});

it("allows verification after cancel-all returns CANCEL_FAILED", async () => {
  const bot = context();

  await runWithBotContext(bot, async () => {
    cancel.mockReset().mockResolvedValue({
      data: { status: "CANCEL_FAILED" },
    });
    const protection = new SharpMoveProtection(wallet);

    try {
      protection.onFairValue(530_000);
      const pause = bot.state.sharpMovePause!;

      await vi.waitFor(() => {
        expect(pause.sweepInFlight).toBe(false);
      });

      expect(cancel).toHaveBeenCalledOnce();
      expect(pause.needsSweep).toBe(false);
      expect(bot.state.sharpMovePause).toBe(pause);
    } finally {
      await protection.stop();
    }
  });
});

it("sweeps a late own order replayed after the initial cancel-all", async () => {
  const bot = context();
  bot.config.ASSET_ID = "1";
  await runWithBotContext(bot, async () => {
    const protection = new SharpMoveProtection(wallet);
    cancel.mockResolvedValue({ data: { status: "CANCELLED" } });
    try {
      registerOwnOrder({
        id: "late",
        account: "me",
        epoch: 2n,
        side: "buy",
        size: 1_000_000,
        price: 500_000,
        time: 0,
      });
      protection.onFairValue(530_000);
      await Promise.resolve();
      const localBook = createLocalOrderBookState(1n);
      installBookSnapshot(localBook, {
        assetId: 1n,
        epoch: 2n,
        seqId: 11n,
        ts: 0n,
        bids: [],
        asks: [],
      });
      const update = {
        type: "order",
        assetId: 1n,
        epoch: 2n,
        seqId: 11n,
        ts: 1n,
        data: {
          orderId: "late",
          size: 1_000_000n,
          price: 500_000n,
          arrivalTime: 1n,
          side: "buy",
          epoch: 2n,
        },
      } as const;
      const privateStream = {
        seqId: null,
        requiredSnapshotSeq: 0n,
        disconnected: false,
        buffered: [update],
      };
      expect(
        recoverPrivateStream(
          {
            localBook,
            privateStream,
            bookReady: true,
            requestSweep: () => protection.requestSweep(),
          },
          10n,
          new RuntimeEventQueue(),
        ),
      ).toBe(true);
      expect(bot.state.pending.has("late")).toBe(true);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledTimes(2), { timeout: 2500 });
      expect(bot.state.sharpMovePause?.sweepCount).toBe(2);
    } finally {
      await protection.stop();
    }
  });
});
