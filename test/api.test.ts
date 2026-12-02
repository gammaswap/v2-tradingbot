import { afterEach, describe, expect, it, vi } from "vitest";
import { CFG } from "../src/config/config.js";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import {
  apiGetPending,
  apiGetPosition,
  getInfoClientOptions,
  normalizeAsset,
  protocolAmountToSdkInput,
  protocolPriceToSdkInput,
} from "../src/api/api.js";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("asset API normalization", () => {
  it("normalizes an unresolved asset without inferring resolution from price", () => {
    expect(
      normalizeAsset({
        assetId: "123",
        epoch: "7",
        registered: true,
        expiration: "1700000900",
        assetType: "2",
        strikePrice: "500000",
        resolutionPrice: "0",
        isResolved: false,
        ledger: "0xledger",
      }),
    ).toEqual({
      assetId: 123n,
      epoch: 7n,
      registered: true,
      expiration: 1700000900n,
      assetType: 2n,
      strikePrice: 500000n,
      resolutionPrice: 0n,
      isResolved: false,
      ledger: "0xledger",
    });
  });

  it("trusts isResolved even when resolutionPrice is zero", () => {
    const asset = normalizeAsset({
      assetId: "123",
      epoch: "8",
      registered: true,
      expiration: "1700001800",
      assetType: "2",
      strikePrice: "500000",
      resolutionPrice: "0",
      isResolved: true,
      ledger: "0xledger",
    });

    expect(asset.isResolved).toBe(true);
    expect(asset.resolutionPrice).toBe(0n);
  });

  it("rejects malformed protocol numeric fields", () => {
    expect(() =>
      normalizeAsset({
        assetId: "123",
        epoch: "not-a-number",
        registered: true,
        expiration: "1700000900",
        assetType: "2",
        strikePrice: "500000",
        resolutionPrice: "0",
        isResolved: false,
        ledger: "0xledger",
      }),
    ).toThrow("Invalid bigint field asset.epoch");
  });

  it("preserves optional epoch statistics without losing integer precision", () => {
    const asset = normalizeAsset({
      assetId: "123",
      epoch: "7",
      registered: true,
      expiration: "1700000900",
      assetType: "2",
      strikePrice: "500000",
      resolutionPrice: "0",
      isResolved: false,
      ledger: "0xledger",
      totalVolume: "9007199254740993",
      totalMargin: "0",
    });

    expect(asset.totalVolume).toBe(9_007_199_254_740_993n);
    expect(asset.totalMargin).toBe(0n);
  });
});

describe("SDK snapshot metadata", () => {
  function context() {
    const bot = createBotContext({
      ASSET_ID: "123",
      API_URL: "https://sdk-migration.invalid/api/",
      API_KEY: "",
      API_SECRET: "",
    });
    bot.state.account = "0x1111111111111111111111111111111111111111";
    bot.state.epoch = 7n;
    return bot;
  }

  it.each([undefined, "0", "9007199254740993"])(
    "preserves the position boundary %s through SDK and bot normalization",
    async (bookSeqId) => {
      const bot = context();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              account: bot.state.account,
              assetId: "123",
              epoch: "7",
              ts: "1",
              ...(bookSeqId == null ? {} : { bookSeqId }),
              size: "1000000",
              balance: "400000",
              margin: "400000",
              pnl: "0",
              side: false,
              bSide: false,
              mSide: false,
              pSide: false,
            }),
            { status: 200 },
          ),
        ),
      );

      const result = await runWithBotContext(bot, () => apiGetPosition(7n));

      expect(result.bookSeqId).toBe(bookSeqId == null ? undefined : BigInt(bookSeqId));
    },
  );

  it("preserves the pending-order snapshot sequence", async () => {
    const bot = context();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            assetId: "123",
            epoch: "7",
            ts: "1",
            seqId: "9007199254740993",
            buys: [],
            sells: [],
          }),
          { status: 200 },
        ),
      ),
    );

    const result = await runWithBotContext(bot, () => apiGetPending(bot.state.account, 7n));

    expect(result.seqId).toBe(9_007_199_254_740_993n);
  });
});

describe("API client configuration", () => {
  it("passes the configured timeout to the SDK info client", () => {
    expect(getInfoClientOptions().timeoutMs).toBe(CFG.API_TIMEOUT_MS);
  });
});

describe("existing API value conversions", () => {
  it("converts whole-unit order sizes and fractional prices for the SDK", () => {
    expect(protocolPriceToSdkInput(500000n)).toBe("50.0");
    expect(protocolAmountToSdkInput(1_000_000n)).toBe("1");
    expect(protocolAmountToSdkInput(2_000_000n)).toBe("2");
  });

  it("retains fractional amount conversion independently of order-size validation", () => {
    expect(protocolAmountToSdkInput(1_250_000n)).toBe("1.25");
  });
});
