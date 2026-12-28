import { describe, expect, it, vi } from "vitest";
import { handleControlRequest } from "../src/runtime/controlServer.js";

describe("bot control server", () => {
  it("returns status data and serializes bigint values", async () => {
    expect(
      handleControlRequest(
        { command: "status" },
        {
          getStatus: () => ({ epoch: 42n, fairValue: { protocolPrice: 600_000 } }),
          setLadderNearTicks: vi.fn(),
        },
      ),
    ).toEqual({
      ok: true,
      data: { epoch: 42n, fairValue: { protocolPrice: 600_000 } },
    });
  });

  it("returns an error for an unknown command", async () => {
    expect(
      handleControlRequest(
        { command: "cancel-all" },
        {
          getStatus: () => ({}),
          setLadderNearTicks: vi.fn(),
        },
      ),
    ).toEqual({
      ok: false,
      error: "unknown command: cancel-all",
    });
  });

  it("returns the latest quote-model snapshot", () => {
    const quoteModel = {
      updatedAtMs: 123,
      bookMid: 500_000,
      referencePrice: 510_000,
      gamma: 0.01,
      inventorySkew: 0.002,
      calculatedBid: 490_000,
      calculatedAsk: 530_000,
      calculatedMid: 510_000,
      bidSize: 100_000_000,
      askSize: 80_000_000,
    };

    expect(
      handleControlRequest(
        { command: "quote" },
        {
          getStatus: () => ({ quoteModel }),
          setLadderNearTicks: vi.fn(),
        },
      ),
    ).toEqual({
      ok: true,
      data: { quoteModel },
    });
  });

  it("applies an override and resets it through separate requests", () => {
    const handlers = { getStatus: () => ({}), setLadderNearTicks: vi.fn() };
    expect(handleControlRequest({ command: "ladder-set", nearTicks: 10 }, handlers)).toEqual({
      ok: true,
      data: { ladderNearTicksOverride: 10 },
    });
    for (const nearTicks of [undefined, null, "10", 0, 1.5, 500]) {
      expect(handleControlRequest({ command: "ladder-set", nearTicks }, handlers)).toMatchObject({
        ok: false,
      });
    }
    expect(handleControlRequest({ command: "ladder-reset" }, handlers)).toEqual({
      ok: true,
      data: { ladderNearTicksOverride: null },
    });
    expect(handlers.setLadderNearTicks.mock.calls).toEqual([[10], [null]]);
  });

  it("validates flatten limits before starting the bot's close path", () => {
    const handlers = {
      getStatus: () => ({}),
      setLadderNearTicks: vi.fn(),
      flatten: { start: vi.fn(), status: () => ({ phase: "draining" }), resume: vi.fn() },
    };
    const requests = [
      { maxLots: 1 },
      { buyCeilingTicks: 500, sellFloorTicks: 450, maxLots: 2 },
      { buyCeilingTicks: 500.5, maxLots: 2 },
      { sellFloorTicks: 1_000, maxLots: 2 },
      { sellFloorTicks: 400, maxLots: "2" },
      { sellFloorTicks: 400, maxLots: 0 },
      { sellFloorTicks: 400, maxLots: 100_001 },
    ];
    for (const request of requests) {
      expect(handleControlRequest({ command: "flatten-start", ...request }, handlers).ok).toBe(
        false,
      );
    }
    expect(handlers.flatten.start).not.toHaveBeenCalled();
    expect(
      handleControlRequest({ command: "flatten-start", sellFloorTicks: 450, maxLots: 2 }, handlers),
    ).toEqual({ ok: true, data: { phase: "draining" } });
    expect(handlers.flatten.start).toHaveBeenCalledExactlyOnceWith({
      side: "sell",
      limitPrice: 450_000,
      maxSize: 2_000_000,
    });
  });
});
