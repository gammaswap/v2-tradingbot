import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Wallet } from "ethers";
import { expect, it, vi } from "vitest";
import { handleControlRequest, type ControlServerOptions } from "../src/runtime/controlServer.js";
import { RuntimeEventQueue } from "../src/runtime/events.js";
import { TradingBot, type TradingBotOptions } from "../src/runtime/tradingBot.js";
import { encodeAssetId } from "../src/utils/assetIdUtils.js";

const { api, startControlServer } = vi.hoisted(() => ({
  api: {
    apiGetAsset: vi.fn(),
    apiGetOrderStatus: vi.fn(),
    apiGetBook: vi.fn(),
    apiGetBalance: vi.fn(),
    apiGetPending: vi.fn(),
    apiGetPosition: vi.fn(),
    apiSendOrder: vi.fn(),
    apiCancelOrder: vi.fn(),
  },
  startControlServer: vi.fn(),
}));
vi.mock("../src/api/api.js", () => api);
vi.mock("../src/runtime/controlServer.js", async (original) => ({
  ...(await original<typeof import("../src/runtime/controlServer.js")>()),
  startControlServer,
}));
vi.mock("../src/runtime/oracle.js", () => ({
  startOracleFeed: async () => ({ close: async () => {}, waitForFirstPrice: async () => true }),
}));
vi.mock("../src/runtime/orderbook.js", () => ({
  startOrderBookFeed: async () => ({ close: async () => {} }),
}));

it.each(["resume", "start"] as const)(
  "restores a persisted pause and requires a fresh %s command",
  async (action) => {
    const directory = mkdtempSync(join(tmpdir(), "gammaswap-flatten-"));
    vi.stubEnv("XDG_STATE_HOME", directory);
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const assetId = encodeAssetId(1n, 2, 1_700_000_000, 900, "0", 0);
    const wallet = Wallet.createRandom() as unknown as Wallet;
    const options: TradingBotOptions = {
      wallet,
      apiUrl: "https://example.com/api",
      chainId: 1,
      assetId: assetId.toString(),
      controlSocketPath: join(directory, "maker.sock"),
      contracts: {
        exchange: "0x1111111111111111111111111111111111111111",
        ledger: "0x2222222222222222222222222222222222222222",
        settlementToken: "0x3333333333333333333333333333333333333333",
      },
      isTaker: false,
      fairValue: { enabled: false },
      quote: { quoteLoopMs: 1_000, quoteJitterMs: 0 },
      risk: { baseReserveMin: 0, maxContractExposurePct: 5 },
    };
    const path = join(
      directory,
      "gammaswap",
      "v2-tradingbot",
      `maker-1-${wallet.address.toLowerCase()}-${assetId}.paused`,
    );
    const original = new TradingBot(options);
    let restarted: TradingBot | undefined;
    let handlers!: ControlServerOptions;
    try {
      original["running"] = true;
      original["context"].state.epoch = 4n;
      original["startFlatten"](
        { side: "sell", limitPrice: 400_000, maxSize: 1_000_000 },
        new RuntimeEventQueue(),
      );
      original["context"].state.flatten!.phase = "flat";
      expect(statSync(path).mode & 0o777).toBe(0o600);

      vi.resetAllMocks();
      startControlServer.mockImplementation(async (options: ControlServerOptions) => {
        handlers = options;
        return { close: async () => {} };
      });
      api.apiGetAsset.mockResolvedValue({
        assetId,
        epoch: 5n,
        expiration: 1_700_000_900n,
        strikePrice: 500_000n,
        registered: true,
        isResolved: false,
      });
      api.apiGetPending.mockResolvedValue({ assetId, epoch: 5n, seqId: 1n, buys: [], sells: [] });
      api.apiGetPosition.mockResolvedValue({
        assetId,
        epoch: 5n,
        bookSeqId: 1n,
        txId: 1n,
        size: action === "resume" ? 0n : 2_000_000n,
        side: false,
      });
      api.apiGetBalance.mockResolvedValue({ balance: 1_000_000_000n, pending: 0n, txId: 1n });
      const bid = {
        id: "external-bid",
        epoch: 5n,
        account: "external",
        side: "buy",
        price: 490_000,
        size: 5_000_000,
        time: 1,
      };
      const ask = { ...bid, id: "external-ask", side: "sell", price: 510_000 };
      api.apiGetBook.mockResolvedValue({
        assetId,
        epoch: 5n,
        seqId: 1n,
        ts: 1n,
        bids: [{ price: bid.price, size: bid.size, orderCount: 1, orders: [bid] }],
        asks: [{ price: ask.price, size: ask.size, orderCount: 1, orders: [ask] }],
      });
      api.apiSendOrder.mockResolvedValue({ data: { status: "REJECTED" } });

      restarted = new TradingBot(options);
      const boot = restarted.start();
      await vi.advanceTimersByTimeAsync(8_000);
      await boot;
      await vi.advanceTimersByTimeAsync(2_000);
      expect(handleControlRequest({ command: "flatten-status" }, handlers)).toMatchObject({
        ok: true,
        data: { phase: "paused", side: null, limitTicks: null, epoch: "5" },
      });
      expect(api.apiSendOrder).not.toHaveBeenCalled();

      const request =
        action === "resume"
          ? { command: "flatten-resume" }
          : { command: "flatten-start", sellFloorTicks: 450, maxLots: 1 };
      expect(handleControlRequest(request, handlers)).toMatchObject({
        ok: true,
        data: { phase: action === "resume" ? "inactive" : "draining" },
      });
      expect(existsSync(path)).toBe(action === "start");
      await vi.advanceTimersByTimeAsync(100);
      expect(api.apiSendOrder).toHaveBeenCalled();
      if (action === "start") {
        expect(api.apiSendOrder.mock.calls[0]?.[1]).toMatchObject({
          side: "sell",
          price: 450_000,
          size: 1_000_000,
        });
      }
    } finally {
      await restarted?.stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
