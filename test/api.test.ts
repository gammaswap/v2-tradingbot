import { afterEach, describe, expect, it, vi } from "vitest";
import { Wallet, ZeroAddress, ZeroHash } from "ethers";
import { HttpResponseError, HttpTransportError, TimeInForce } from "@gammaswap/v2-exchange-sdk";
import { performance } from "node:perf_hooks";
import { Logger } from "../src/utils/logger.js";
import { CFG } from "../src/config/config.js";
import { createBotContext, runWithBotContext } from "../src/runtime/context.js";
import {
  apiCancelReplaceOrder,
  apiCancelOrder,
  apiGetBalance,
  apiGetOrderStatus,
  apiGetPending,
  apiGetPosition,
  apiSendOrder,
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

  it.each(["pending", "unknown", "completed"] as const)(
    "reads a %s operation status through the SDK",
    async (processingStatus) => {
      const hash = `0x${"AB".repeat(32)}`;
      const fetchMock = vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            hash,
            kind: "placement",
            processingStatus,
            outcome: processingStatus === "completed" ? "accepted" : null,
            order: {
              hash,
              status: "partially-filled",
              originalSize: "10000000",
              filledSize: "3000000",
              remainingSize: "7000000",
              cancelledSize: "0",
            },
          }),
          { status: 200 },
        ),
      );
      vi.stubGlobal("fetch", fetchMock);
      const result = await runWithBotContext(context(), () => apiGetOrderStatus(hash));
      expect(result.hash).toBe(hash.toLowerCase());
      expect(result.processingStatus).toBe(processingStatus);
      expect(result.order?.filledSize).toBe(3_000_000n);
      expect(fetchMock.mock.calls[0][0]).toBe(
        `https://sdk-migration.invalid/api/orders/status/${hash.toLowerCase()}`,
      );
    },
  );

  it("rejects an order status for a different hash", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(
          JSON.stringify({
            hash: `0x${"22".repeat(32)}`,
            kind: null,
            processingStatus: "unknown",
            outcome: null,
          }),
          { status: 200 },
        ),
      ),
    );
    await expect(
      runWithBotContext(context(), () => apiGetOrderStatus(`0x${"11".repeat(32)}`)),
    ).rejects.toThrow("Order status response has an unexpected hash");
  });

  it.each([undefined, "0", "9007199254740993"])(
    "preserves position sequence and transaction IDs %s through SDK and bot normalization",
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
              ...(bookSeqId == null ? {} : { txId: bookSeqId }),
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
      expect(result.txId).toBe(bookSeqId == null ? undefined : BigInt(bookSeqId));
    },
  );

  it.each([undefined, "0", "9007199254740993"])(
    "preserves balance transaction ID %s through SDK and bot normalization",
    async (txId) => {
      const bot = context();
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue(
          new Response(
            JSON.stringify({
              account: bot.state.account,
              ts: "1",
              ...(txId == null ? {} : { txId }),
              balance: "1000000",
              pending: "400000",
            }),
            { status: 200 },
          ),
        ),
      );

      const result = await runWithBotContext(bot, () => apiGetBalance());

      expect(result.txId).toBe(txId == null ? undefined : BigInt(txId));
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

describe("HTTP request timing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it.each([200, 400, 429])("records HTTP %s and preserves the response", async (status) => {
    const bot = createBotContext({ ASSET_ID: "123", API_KEY: "private-key", API_SECRET: "" });
    const response = new Response("original body", { status });
    const fetchMock = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetchMock);
    const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(145.6);
    const url = "https://exchange.invalid/orders?token=private-query";
    const controller = new AbortController();
    const init = {
      method: "POST",
      body: "private-body",
      signal: controller.signal,
      headers: { "Content-Type": "application/json" },
    };

    const result = await runWithBotContext(bot, () => getInfoClientOptions().fetch(url, init));

    expect(result).toBe(response);
    expect(await result.text()).toBe("original body");
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(url, {
      ...init,
      headers: expect.any(Headers),
    });
    const headers = fetchMock.mock.calls[0][1].headers as Headers;
    expect(headers.get("X-API-KEY")).toBe("private-key");
    expect(headers.get("Content-Type")).toBe("application/json");
    expect(debug).toHaveBeenLastCalledWith("operation finished", {
      assetId: "123",
      method: "POST",
      path: "/orders",
      operation: "http",
      timingId: expect.any(Number),
      durationMs: 46,
      outcome: "returned",
      httpStatus: status,
      httpOk: status === 200,
    });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("private-");
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([new Error("network"), new DOMException("aborted", "AbortError")])(
    "records a failed fetch and preserves its error: %s",
    async (error) => {
      const bot = createBotContext({ ASSET_ID: "123", API_KEY: "", API_SECRET: "" });
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(error));
      vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
      const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(130);

      await expect(
        runWithBotContext(bot, () =>
          getInfoClientOptions().fetch("https://exchange.invalid/balances"),
        ),
      ).rejects.toBe(error);

      expect(warn).toHaveBeenCalledExactlyOnceWith("operation finished", {
        assetId: "123",
        method: "GET",
        path: "/balances",
        operation: "http",
        timingId: expect.any(Number),
        durationMs: 30,
        outcome: "threw",
      });
    },
  );
});

describe("SDK submission timing", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const operations = ["place-order", "cancel-order", "cancel-all", "cancel-replace-order"] as const;
  const wallet = new Wallet(`0x${"1".repeat(64)}`);
  const target = `0x${"a".repeat(64)}`;
  const order = { epoch: 7n, side: "buy", price: 401_000, size: 2_000_000, nonce: 123n } as const;

  function submit(
    operation: (typeof operations)[number],
    onPrepared: (...hashes: string[]) => void,
  ) {
    const bot = createBotContext({
      ASSET_ID: "123",
      CHAIN_ID: 84532,
      API_URL: "https://submission-timing.invalid/api/",
      API_KEY: "",
      API_SECRET: "",
    });
    return runWithBotContext(bot, () => {
      if (operation === "place-order") return apiSendOrder(wallet, order, onPrepared);
      if (operation === "cancel-replace-order")
        return apiCancelReplaceOrder(
          wallet,
          {
            ...order,
            orderHash: target,
            replacementNonce: 456n,
          },
          onPrepared,
        );
      return apiCancelOrder(
        wallet,
        7n,
        operation === "cancel-all" ? ZeroHash : target,
        123n,
        onPrepared,
      );
    });
  }

  it.each(operations)(
    "records %s without changing preparation or returned data",
    async (operation) => {
      const debug = vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
      vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
      const events: string[] = [];
      const status =
        operation === "place-order"
          ? "REJECTED"
          : operation === "cancel-replace-order"
            ? "SUCCESS"
            : "CANCELLED";
      const fetchMock = vi.fn(async () => {
        events.push("post");
        return new Response(JSON.stringify({ status }), { status: 200 });
      });
      vi.stubGlobal("fetch", fetchMock);

      const result = await submit(operation, () => {
        events.push("prepared");
      });

      expect(events).toEqual(["prepared", "post"]);
      expect(result.data).toEqual({ status });
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(debug).toHaveBeenCalledWith(
        "operation finished",
        expect.objectContaining({
          operation,
          assetId: "123",
          epoch: "7",
          nonce: "123",
          durationMs: expect.any(Number),
          outcome: "returned",
          exchangeStatus: status,
        }),
      );
      const starts = debug.mock.calls.filter(([message]) => message === "operation started");
      expect(starts.map(([, fields]) => (fields as Record<string, unknown>).operation)).toEqual([
        operation,
        "http",
      ]);
    },
  );

  it.each(operations)("records failed %s while preserving the SDK rejection", async (operation) => {
    vi.spyOn(Logger.prototype, "debug").mockImplementation(() => undefined);
    const warn = vi.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "INVALID_ORDER" }), {
            status: 400,
            statusText: "Bad Request",
          }),
      ),
    );

    await expect(submit(operation, () => undefined)).rejects.toMatchObject({
      constructor: HttpResponseError,
      status: 400,
      data: { error: "INVALID_ORDER" },
    });
    expect(warn).toHaveBeenCalledWith(
      "operation finished",
      expect.objectContaining({
        operation,
        epoch: "7",
        nonce: "123",
        durationMs: expect.any(Number),
        outcome: "threw",
      }),
    );
  });
});

describe("pre-submission order hashes", () => {
  const wallet = new Wallet(`0x${"1".repeat(64)}`);
  const exchange = "0x2222222222222222222222222222222222222222";
  const ledger = "0x3333333333333333333333333333333333333333";
  const cases = [
    { name: "SDK defaults / GTC", side: "buy", tif: undefined, exchange: "", ledger },
    { name: "custom contracts / IOC", side: "sell", tif: TimeInForce.IOC, exchange, ledger },
    {
      name: "incomplete overrides / ALO",
      side: "buy",
      tif: TimeInForce.ALO,
      exchange,
      ledger: ZeroAddress,
    },
    { name: "custom contracts / FOK", side: "sell", tif: TimeInForce.FOK, exchange, ledger },
  ] as const;

  function context(contracts: { exchange: string; ledger: string } = cases[0]) {
    return createBotContext({
      ASSET_ID: "123",
      CHAIN_ID: 84532,
      API_URL: "https://order-hashes.invalid/api/",
      API_KEY: "",
      API_SECRET: "",
      EXCHANGE_ADDRESS: contracts.exchange,
      LEDGER_ADDRESS: contracts.ledger,
    });
  }

  const order = { epoch: 7n, side: "buy", price: 401_000, size: 2_000_000, nonce: 123n } as const;

  it.each(cases)("matches the SDK's submitted order hash: $name", async (testCase) => {
    const bot = context(testCase);
    const events: string[] = [];
    const onPrepared = vi.fn(() => events.push("prepared"));
    const fetchMock = vi.fn(() => {
      events.push("post");
      return Promise.resolve(new Response('{"status":"ACCEPTED"}', { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const submission = runWithBotContext(bot, () =>
      apiSendOrder(wallet, { ...order, side: testCase.side, tif: testCase.tif }, onPrepared),
    );

    expect(events).toEqual(["prepared", "post"]);
    const result = await submission;
    expect(onPrepared).toHaveBeenCalledExactlyOnceWith(result.request.orderHash);
    expect(result.request.order.nonce).toBe("123");
    expect(result.request.order.size).toBe("2000000");
    expect(result.request.order.price).toBe("401000");
    expect(result.request.order.timeInForce).toBe((testCase.tif ?? TimeInForce.GTC).toString());
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://order-hashes.invalid/api/orders",
      expect.objectContaining({ method: "POST", body: JSON.stringify(result.request) }),
    );
  });

  it.each(cases)("matches the SDK's replacement order hash: $name", async (testCase) => {
    const bot = context(testCase);
    const events: string[] = [];
    const onPrepared = vi.fn(() => events.push("prepared"));
    const fetchMock = vi.fn(() => {
      events.push("post");
      return Promise.resolve(new Response('{"status":"SUCCESS"}', { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    const submission = runWithBotContext(bot, () =>
      apiCancelReplaceOrder(
        wallet,
        {
          ...order,
          side: testCase.side,
          orderHash: `0x${"a".repeat(64)}`,
          replacementNonce: 456n,
          timeInForce: testCase.tif,
        },
        onPrepared,
      ),
    );

    expect(events).toEqual(["prepared", "post"]);
    const result = await submission;
    expect(onPrepared).toHaveBeenCalledExactlyOnceWith(
      result.request.replacementOrderHash,
      result.request.orderHash,
    );
    expect(result.request.replacementOrderHash).not.toBe(result.request.orderHash);
    expect(result.request.cancelReplace.nonce).toBe("123");
    expect(result.request.replacement.nonce).toBe("456");
    expect(result.request.replacement.size).toBe("2000000");
    expect(result.request.replacement.timeInForce).toBe(
      (testCase.tif ?? TimeInForce.ALO).toString(),
    );
    expect(fetchMock).toHaveBeenCalledExactlyOnceWith(
      "https://order-hashes.invalid/api/cancel-replace",
      expect.objectContaining({ method: "POST", body: JSON.stringify(result.request) }),
    );
  });

  it.each(cases)("matches the SDK's cancellation hash: $name", async (testCase) => {
    const bot = context(testCase);
    for (const target of [ZeroHash, `0x${"a".repeat(64)}`]) {
      const events: string[] = [];
      const onPrepared = vi.fn(() => events.push("prepared"));
      const fetchMock = vi.fn(() => {
        events.push("post");
        return Promise.resolve(new Response('{"status":"CANCELLED"}', { status: 200 }));
      });
      vi.stubGlobal("fetch", fetchMock);
      const submission = runWithBotContext(bot, () =>
        apiCancelOrder(wallet, order.epoch, target, order.nonce, onPrepared),
      );
      expect(events).toEqual(["prepared", "post"]);
      const result = await submission;
      expect(onPrepared).toHaveBeenCalledExactlyOnceWith(result.request.orderHash);
      expect(result.request.cancel.orderHash).toBe(target);
      expect(result.request.cancel.nonce).toBe("123");
    }
  });

  it("requires an explicit cancellation nonce when exposing its hash", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      runWithBotContext(context(), () =>
        apiCancelOrder(wallet, order.epoch, ZeroHash, undefined, vi.fn()),
      ),
    ).rejects.toThrow("An explicit nonce is required for the onPrepared callback");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("exposes the same replacement and command hashes after a transport failure", async () => {
    const bot = context();
    const onPrepared = vi.fn();
    const input = {
      ...order,
      orderHash: `0x${"a".repeat(64)}`,
      replacementNonce: 456n,
      allOrNothing: true,
    };
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockResolvedValueOnce(new Response('{"status":"SUCCESS"}', { status: 200 })),
    );
    await expect(
      runWithBotContext(bot, () => apiCancelReplaceOrder(wallet, input, onPrepared)),
    ).rejects.toThrow(HttpTransportError);
    expect(onPrepared).toHaveBeenCalledOnce();

    const result = await runWithBotContext(bot, () =>
      apiCancelReplaceOrder(wallet, input, onPrepared),
    );
    expect(onPrepared.mock.calls).toEqual([
      [result.request.replacementOrderHash, result.request.orderHash],
      [result.request.replacementOrderHash, result.request.orderHash],
    ]);
  });

  it("keeps SDK nonce allocation available when no callback is supplied", async () => {
    const bot = context();
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response('{"status":"ACCEPTED"}', { status: 200 })),
    );

    const result = await runWithBotContext(bot, () =>
      apiSendOrder(wallet, { ...order, nonce: undefined }),
    );

    expect(BigInt(result.request.order.nonce)).toBeGreaterThan(0n);
  });

  it("requires an explicit nonce when exposing the hash before submission", async () => {
    const bot = context();
    const fetchMock = vi.fn();
    const onPrepared = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    await expect(
      runWithBotContext(bot, () =>
        apiSendOrder(wallet, { ...order, nonce: undefined }, onPrepared),
      ),
    ).rejects.toThrow("An explicit nonce is required for the onPrepared callback");

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onPrepared).not.toHaveBeenCalled();
  });

  it("exposes the same hash when retrying the same nonce after a transport failure", async () => {
    const bot = context();
    const onPrepared = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockRejectedValueOnce(new Error("connection lost"))
        .mockResolvedValueOnce(new Response('{"status":"ACCEPTED"}', { status: 200 })),
    );

    await expect(
      runWithBotContext(bot, () => apiSendOrder(wallet, order, onPrepared)),
    ).rejects.toThrow(HttpTransportError);
    expect(onPrepared).toHaveBeenCalledOnce();

    const result = await runWithBotContext(bot, () => apiSendOrder(wallet, order, onPrepared));

    expect(onPrepared.mock.calls).toEqual([[result.request.orderHash], [result.request.orderHash]]);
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
