import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPredictTopOfBookFeed, type PredictMarket } from "../src/index.js";

const target = { assetId: "123", epoch: 2n, expiration: 1_800_000_000n };
const fetchMock = vi.fn<typeof fetch>();
const market = { id: 42, status: "REGISTERED", tradingStatus: "OPEN" };
const clock = 1_700_000_000_000;

function data(value: unknown): Response {
  return Response.json({ success: true, data: value });
}

function start(outcome: PredictMarket["outcome"] = "yes", requestTimeoutMs = 100) {
  const controller = new AbortController();
  const publish = vi.fn();
  const resolveMarket = vi.fn(() => ({ marketId: 42, outcome }));
  createPredictTopOfBookFeed({
    apiKey: "key",
    pollMs: 1_000,
    requestTimeoutMs,
    resolveMarket,
  }).start(target, publish, controller.signal);
  return { controller, publish, resolveMarket };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(clock);
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it.each([
  { outcome: "yes", bestBid: 481_234, bestAsk: 520_100 },
  { outcome: "no", bestBid: 479_900, bestAsk: 518_766 },
] as const)(
  "converts the $outcome quote and re-verifies an unchanged book",
  async ({ outcome, ...prices }) => {
    fetchMock.mockImplementation(async (url) =>
      String(url).endsWith("/quote")
        ? data({ marketId: 42, bestBid: { price: 0.481234 }, bestAsk: { price: 0.5201 } })
        : data(market),
    );
    const { controller, publish, resolveMarket } = start(outcome);
    await vi.advanceTimersByTimeAsync(0);
    expect(resolveMarket).toHaveBeenCalledWith(target);
    expect(fetchMock).toHaveBeenCalledWith(
      "https://api.predict.fun/v1/markets/42/quote",
      expect.objectContaining({ headers: { "x-api-key": "key" } }),
    );
    expect(publish).toHaveBeenLastCalledWith({ ...prices, verifiedAtMs: clock });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(publish).toHaveBeenLastCalledWith({ ...prices, verifiedAtMs: clock + 1_000 });
    controller.abort();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  },
);

it("preserves a missing side when converting to NO", async () => {
  fetchMock
    .mockResolvedValueOnce(data(market))
    .mockResolvedValueOnce(data({ marketId: 42, bestAsk: { price: 0.52 } }));
  const { publish } = start("no");
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenCalledWith({ bestBid: 480_000, bestAsk: null, verifiedAtMs: clock });
});

it("publishes unavailable for unmapped or non-trading markets", async () => {
  const publish = vi.fn();
  createPredictTopOfBookFeed({
    apiKey: "key",
    pollMs: 1_000,
    resolveMarket: () => undefined,
  }).start(target, publish, new AbortController().signal);
  expect(publish).toHaveBeenCalledWith(null);
  expect(fetchMock).not.toHaveBeenCalled();
  fetchMock.mockResolvedValueOnce(data({ ...market, status: "PAUSED" }));
  const closed = start();
  await vi.advanceTimersByTimeAsync(0);
  expect(closed.publish).toHaveBeenCalledWith(null);
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it("backs off a rate-limited poll and times out an in-flight request", async () => {
  fetchMock
    .mockResolvedValueOnce(new Response(null, { status: 429, headers: { "RateLimit-Reset": "3" } }))
    .mockImplementationOnce(
      (_url, init) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    );
  const { controller, publish } = start();
  await vi.advanceTimersByTimeAsync(2_999);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(publish).toHaveBeenCalledExactlyOnceWith(null);
  await vi.advanceTimersByTimeAsync(101);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1][1]?.signal?.aborted).toBe(true);
  expect(publish.mock.calls).toEqual([[null], [null]]);
  controller.abort();
});

it("aborts promptly and ignores a response after the subscription stops", async () => {
  let reply!: (response: Response) => void;
  fetchMock.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  const { controller, publish } = start();
  controller.abort();
  expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(true);
  reply(data(market));
  await vi.advanceTimersByTimeAsync(2_000);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(publish).not.toHaveBeenCalled();
});
