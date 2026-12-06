import { describe, expect, it } from "vitest";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import { applyPositionSnapshot } from "../src/runtime/inventory.js";
import type { ApiPositionResponse } from "../src/utils/types.js";

function position(overrides: Partial<ApiPositionResponse> = {}): ApiPositionResponse {
  return {
    account: "account",
    assetId: 1n,
    epoch: 3n,
    ts: 1,
    bookSeqId: 100n,
    size: 10_000_000n,
    balance: 4_000_000n,
    margin: 4_000_000n,
    pnl: 0n,
    side: false,
    bSide: true,
    mSide: false,
    pSide: false,
    ...overrides,
  };
}

function context() {
  const bot = createBotContext({ ASSET_ID: "1" });
  bot.state.epoch = 3n;
  return bot;
}

describe("position inventory reconciliation", () => {
  it.each([false, true])("uses contract quantity and position side (short=%s)", (side) => {
    const bot = context();
    runWithBotContext(bot, () => {
      expect(applyPositionSnapshot(position({ side }))).toBe(true);
      expect(bot.state.invBase).toBe(side ? -10_000_000 : 10_000_000);
      expect(bot.state.inventorySeq).toEqual({ epoch: 3n, seqId: 100n });
    });
  });

  it("preserves newer fill information until a snapshot covers it", () => {
    const bot = context();
    bot.state.invBase = 12_000_000;
    bot.state.inventorySeq = { epoch: 3n, seqId: 102n };

    runWithBotContext(bot, () => {
      expect(applyPositionSnapshot(position({ bookSeqId: 101n }))).toBe(false);
      expect(bot.state.invBase).toBe(12_000_000);
      expect(bot.state.inventorySeq?.seqId).toBe(102n);

      expect(applyPositionSnapshot(position({ bookSeqId: 102n, size: 12_000_000n }))).toBe(true);
      expect(bot.state.invBase).toBe(12_000_000);
    });
  });

  it("distinguishes a zero sequence from a legacy response without a boundary", () => {
    const bot = context();
    runWithBotContext(bot, () => {
      expect(applyPositionSnapshot(position({ bookSeqId: 0n }))).toBe(true);
      expect(bot.state.inventorySeq).toEqual({ epoch: 3n, seqId: 0n });

      expect(applyPositionSnapshot(position({ bookSeqId: undefined, size: 5_000_000n }))).toBe(
        true,
      );
      expect(bot.state.invBase).toBe(5_000_000);
      expect(bot.state.inventorySeq).toBeNull();
    });
  });

  it.each([{ assetId: 2n }, { epoch: 2n }])("rejects another book's position: %s", (scope) => {
    const bot = context();
    bot.state.invBase = 123;
    runWithBotContext(bot, () => {
      expect(applyPositionSnapshot(position(scope))).toBe(false);
      expect(bot.state.invBase).toBe(123);
    });
  });

  it("accepts a closed epoch's reconciled position without keeping a live fill cursor", () => {
    const bot = context();
    bot.state.resolvedEpoch = 3n;
    bot.state.inventorySeq = { epoch: 3n, seqId: 102n };
    runWithBotContext(bot, () => {
      expect(applyPositionSnapshot(position({ bookSeqId: 0n, size: 0n }))).toBe(true);
      expect(bot.state.invBase).toBe(0);
      expect(bot.state.inventorySeq).toBeNull();
    });
  });

  it("does not carry a previous epoch's cursor into the next position", () => {
    const bot = context();
    bot.state.inventorySeq = { epoch: 2n, seqId: 1_000n };
    runWithBotContext(bot, () => {
      expect(applyPositionSnapshot(position({ bookSeqId: 1n }))).toBe(true);
      expect(bot.state.inventorySeq).toEqual({ epoch: 3n, seqId: 1n });
    });
  });
});
