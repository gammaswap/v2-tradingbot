import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/runtime/wallet.js", () => ({
  resolveTradingWallet: () => ({ address: "0x4444444444444444444444444444444444444444" }),
}));

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("PRODUCTION_MODE", "false");
  vi.stubEnv("API_URL", "https://example.com/api");
  vi.stubEnv("CHAIN_ID", "1");
  vi.stubEnv("ASSET_ID", "1");
  vi.stubEnv("EXCHANGE_ADDRESS", "0x1111111111111111111111111111111111111111");
  vi.stubEnv("LEDGER_ADDRESS", "0x2222222222222222222222222222222222222222");
  vi.stubEnv("SETTLEMENT_TOKEN", "0x3333333333333333333333333333333333333333");
  vi.stubEnv("ORACLE_NOTIFY_MIN_CHANGE_TICKS", undefined);
  vi.stubEnv("ORACLE_NOTIFY_INTERVAL_MS", undefined);
  vi.stubEnv("PREDICT_QUOTE_FILTER_ENABLED", undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("Predict.fun maker quote filter", () => {
  const marketMap = JSON.stringify([
    { expiration: "1800000000", marketId: 789, outcome: "yes" },
    { expiration: "1800000300", marketId: 790, outcome: "no" },
  ]);

  function enableFilter() {
    vi.stubEnv("IS_TAKER", "false");
    vi.stubEnv("PREDICT_QUOTE_FILTER_ENABLED", "true");
    vi.stubEnv("PREDICT_API_KEY", "example-key");
    vi.stubEnv("PREDICT_MARKET_MAP", marketMap);
    vi.stubEnv("PREDICT_WEBSOCKET", "true");
    vi.stubEnv("PREDICT_BUFFER_TICKS", "2");
    vi.stubEnv("PREDICT_POLL_MS", "1500");
    vi.stubEnv("PREDICT_STALE_AFTER_MS", "4500");
    vi.stubEnv("PREDICT_REQUEST_TIMEOUT_MS", "2500");
  }

  it.each([undefined, "false"])("leaves the filter unset when enabled is %s", async (enabled) => {
    vi.stubEnv("PREDICT_QUOTE_FILTER_ENABLED", enabled);
    vi.stubEnv("PREDICT_MARKET_MAP", "invalid JSON");
    const { createBotOptionsFromEnvironment } =
      await import("../src/app/createBotOptionsFromEnv.js");
    expect(createBotOptionsFromEnvironment().externalQuoteFilter).toBeUndefined();
  });

  it("injects the configured feed and resolves matching expirations for this asset", async () => {
    enableFilter();
    const adapter = await import("../src/predictTopOfBook.js");
    const feed = { start: vi.fn() };
    const createFeed = vi.spyOn(adapter, "createPredictTopOfBookFeed").mockReturnValue(feed);
    const { createBotOptionsFromEnvironment } =
      await import("../src/app/createBotOptionsFromEnv.js");

    expect(createBotOptionsFromEnvironment().externalQuoteFilter).toEqual({
      feed,
      bufferTicks: 2,
      staleAfterMs: 4_500,
    });
    expect(createFeed).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        apiKey: "example-key",
        websocket: true,
        pollMs: 1_500,
        requestTimeoutMs: 2_500,
      }),
    );
    const { resolveMarket } = createFeed.mock.calls[0][0];
    const target = { assetId: "1", epoch: 456n, expiration: 1_800_000_000n };
    const { Logger } = await import("../src/utils/logger.js");
    const info = vi.spyOn(Logger.prototype, "info").mockImplementation(() => {});
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => {});
    expect(resolveMarket(target)).toEqual({ marketId: 789, outcome: "yes" });
    expect(info).toHaveBeenCalledExactlyOnceWith("selected Predict.fun market", {
      assetId: "1",
      epoch: "456",
      expiration: "1800000000",
      marketId: 789,
      outcome: "yes",
    });
    expect(resolveMarket({ ...target, epoch: 457n, expiration: 1_800_000_300n })).toEqual({
      marketId: 790,
      outcome: "no",
    });
    expect(resolveMarket({ ...target, expiration: 1_800_000_600n })).toBeUndefined();
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "no Predict.fun market mapping for GammaSwap round",
      {
        assetId: "1",
        epoch: "456",
        expiration: "1800000600",
      },
    );
    expect(resolveMarket({ ...target, assetId: "2" })).toBeUndefined();
  });

  it.each([
    ["PREDICT_API_KEY", "", "PREDICT_API_KEY is required"],
    ["PREDICT_MARKET_MAP", "bad json", "must be valid JSON"],
    ["PREDICT_MARKET_MAP", "[]", "must contain at least one entry"],
    [
      "PREDICT_MARKET_MAP",
      '[{"expiration":"1800000000","marketId":789,"outcome":"other"}]',
      "Invalid PREDICT_MARKET_MAP entry",
    ],
    [
      "PREDICT_MARKET_MAP",
      JSON.stringify([...JSON.parse(marketMap), ...JSON.parse(marketMap)]),
      "Duplicate Predict.fun mapping",
    ],
    ["PREDICT_POLL_MS", "0", "PREDICT_POLL_MS must be an integer"],
    ["PREDICT_WEBSOCKET", "yes", "PREDICT_WEBSOCKET must be true or false"],
    ["IS_TAKER", "true", "requires a maker profile"],
  ])("rejects invalid %s at startup", async (name, value, error) => {
    enableFilter();
    vi.stubEnv(name, value);
    const { createBotOptionsFromEnvironment } =
      await import("../src/app/createBotOptionsFromEnv.js");
    expect(() => createBotOptionsFromEnvironment()).toThrow(error);
  });
});

it("forwards an explicit flatten pause marker path", async () => {
  vi.stubEnv("FLATTEN_PAUSE_PATH", "/var/lib/gammaswap/maker1.paused");
  const { createBotOptionsFromEnvironment } = await import("../src/app/createBotOptionsFromEnv.js");
  expect(createBotOptionsFromEnvironment().flattenPausePath).toBe(
    "/var/lib/gammaswap/maker1.paused",
  );
});

it.each([
  [undefined, 5_000],
  ["300000", 300_000],
] as const)("forwards the routine private refresh interval (%s)", async (value, expected) => {
  vi.stubEnv("PRIVATE_REFRESH_MS", value);
  const { createBotOptionsFromEnvironment } = await import("../src/app/createBotOptionsFromEnv.js");
  expect(createBotOptionsFromEnvironment().privateRefreshMs).toBe(expected);
});

it.each([
  [undefined, 10],
  ["20", 20],
] as const)("forwards quote repricing ticks from the environment (%s)", async (value, expected) => {
  vi.stubEnv("QUOTE_REPRICE_TICKS", value);
  const { createBotOptionsFromEnvironment } = await import("../src/app/createBotOptionsFromEnv.js");
  expect(createBotOptionsFromEnvironment().quote?.repriceTicks).toBe(expected);
});

it.each([
  [undefined, 11],
  ["20", 20],
] as const)("forwards quote resize units from the environment (%s)", async (value, expected) => {
  vi.stubEnv("QUOTE_RESIZE_UNITS", value);
  const { createBotOptionsFromEnvironment } = await import("../src/app/createBotOptionsFromEnv.js");
  expect(createBotOptionsFromEnvironment().quote?.resizeUnits).toBe(expected);
});

it.each([
  ["30", undefined, 30, 1_000],
  ["60", "1500", 60, 1_500],
] as const)(
  "forwards sharp move settings (%s, %s)",
  async (ticks, quietMs, expectedTicks, expectedMs) => {
    vi.stubEnv("QUOTE_SHARP_MOVE_TICKS", ticks);
    vi.stubEnv("QUOTE_RESUME_QUIET_MS", quietMs);
    const { createBotOptionsFromEnvironment } =
      await import("../src/app/createBotOptionsFromEnv.js");
    const { quote } = createBotOptionsFromEnvironment();
    expect(quote?.sharpMoveTicks).toBe(expectedTicks);
    expect(quote?.resumeQuietMs).toBe(expectedMs);
  },
);

it("passes expiry widening environment settings into the maker runtime", async () => {
  vi.stubEnv("LADDER_PRICE_MODEL", "2");
  vi.stubEnv("LEVEL_SPACING_NEAR", "25000");
  vi.stubEnv("QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS", "45");
  vi.stubEnv("QUOTE_EXPIRY_WIDEN_MAX_HALF_SPREAD_TICKS", "225");
  vi.stubEnv("QUOTE_EXPIRY_WIDEN_FAIR_VALUE_BAND_TICKS", "125");
  vi.stubEnv("QUOTE_EXPIRY_WIDEN_EXPONENT", "3");
  const { createBotOptionsFromEnvironment } = await import("../src/app/createBotOptionsFromEnv.js");
  const { TradingBot } = await import("../src/runtime/tradingBot.js");
  const bot = new TradingBot(createBotOptionsFromEnvironment());
  expect((bot as any).context.config).toMatchObject({
    LADDER_PRICE_MODEL: 2,
    QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS: 45,
    QUOTE_EXPIRY_WIDEN_MAX_HALF_SPREAD_TICKS: 225,
    QUOTE_EXPIRY_WIDEN_FAIR_VALUE_BAND_TICKS: 125,
    QUOTE_EXPIRY_WIDEN_EXPONENT: 3,
  });
});

describe("oracle notification environment forwarding", () => {
  it.each([
    [undefined, undefined, 2, 500],
    ["4", "1250", 4, 1_250],
  ] as const)(
    "forwards threshold %s and interval %s into the bot",
    async (ticks, interval, expectedTicks, expectedInterval) => {
      vi.stubEnv("ORACLE_NOTIFY_MIN_CHANGE_TICKS", ticks);
      vi.stubEnv("ORACLE_NOTIFY_INTERVAL_MS", interval);

      const { createBotOptionsFromEnvironment } =
        await import("../src/app/createBotOptionsFromEnv.js");
      const { TradingBot } = await import("../src/runtime/tradingBot.js");
      const options = createBotOptionsFromEnvironment();
      const bot = new TradingBot(options);

      expect(options.fairValue?.notifyMinChangeTicks).toBe(expectedTicks);
      expect(options.fairValue?.notifyIntervalMs).toBe(expectedInterval);
      expect((bot as any).context.config.ORACLE_NOTIFY_MIN_CHANGE_TICKS).toBe(expectedTicks);
      expect((bot as any).context.config.ORACLE_NOTIFY_INTERVAL_MS).toBe(expectedInterval);
    },
  );

  it("rejects an invalid environment setting before creating options", async () => {
    vi.stubEnv("ORACLE_NOTIFY_INTERVAL_MS", "0");
    const { createBotOptionsFromEnvironment } =
      await import("../src/app/createBotOptionsFromEnv.js");

    expect(() => createBotOptionsFromEnvironment()).toThrow("ORACLE_NOTIFY_INTERVAL_MS");
  });
});
