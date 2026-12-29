import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createPredictTopOfBookFeed } from "../src/predictTopOfBook.js";

const { sockets } = vi.hoisted(() => ({ sockets: [] as FakeSocket[] }));
type FakeSocket = {
  emit(event: string, data?: Buffer): void;
  send: ReturnType<typeof vi.fn>;
  terminate: ReturnType<typeof vi.fn>;
};
vi.mock("ws", async () => {
  const { EventEmitter } = await import("node:events");
  return {
    default: class extends EventEmitter {
      send = vi.fn();
      terminate = vi.fn();
      constructor() {
        super();
        sockets.push(this);
      }
    },
  };
});

const fetchMock = vi.fn<typeof fetch>();
const metadata = { id: 42, status: "REGISTERED", tradingStatus: "OPEN" };
const book = { marketId: 42, bestBid: { price: 0.4 }, bestAsk: { price: 0.6 } };
const clock = 1_700_000_000_000;

function data(value: unknown): Response {
  return Response.json({ success: true, data: value });
}

function message(socket: FakeSocket, payload: object): void {
  socket.emit("message", Buffer.from(JSON.stringify(payload)));
}

function acknowledge(socket: FakeSocket): void {
  socket.emit("open");
  for (const requestId of [1, 2, 3]) message(socket, { type: "R", requestId, success: true });
}

function start() {
  const controller = new AbortController();
  const publish = vi.fn();
  createPredictTopOfBookFeed({
    apiKey: "key",
    pollMs: 1_000,
    websocket: true,
    resolveMarket: () => ({ marketId: 42, outcome: "no" }),
  }).start({ assetId: "123", epoch: 1n, expiration: 1_800_000_000n }, publish, controller.signal);
  return { controller, publish, socket: sockets[0] };
}

beforeEach(() => {
  sockets.length = 0;
  vi.useFakeTimers();
  vi.setSystemTime(clock);
  fetchMock
    .mockReset()
    .mockImplementation(async (url) => data(String(url).endsWith("/quote") ? book : metadata));
  vi.stubGlobal("fetch", fetchMock);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("waits for REST and preserves a stream quote received during verification", async () => {
  let reply!: (response: Response) => void;
  fetchMock.mockResolvedValueOnce(data(metadata)).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        reply = resolve;
      }),
  );
  const { controller, publish, socket } = start();
  expect(fetchMock).not.toHaveBeenCalled();
  acknowledge(socket);
  expect(socket.send.mock.calls.map(([frame]) => JSON.parse(frame).params[0])).toEqual([
    "predictTopOfBook/42",
    "predictTradingStatus/42",
    "predictMarketStatus/42",
  ]);
  await vi.advanceTimersByTimeAsync(0);
  message(socket, {
    type: "M",
    topic: "predictTopOfBook/42",
    data: { marketId: 42, bestBid: [0.47, 1], bestAsk: [0.55, 2] },
  });
  expect(publish).not.toHaveBeenCalled();
  reply(data(book));
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenLastCalledWith({
    bestBid: 450_000,
    bestAsk: 530_000,
    verifiedAtMs: clock,
  });
  message(socket, { type: "M", topic: "heartbeat", data: clock });
  expect(socket.send).toHaveBeenLastCalledWith(
    JSON.stringify({ method: "heartbeat", data: clock }),
  );
  message(socket, {
    type: "M",
    topic: "predictTopOfBook/42",
    data: { marketId: 42, bestBid: [0.45, 1], bestAsk: [0.58, 1] },
  });
  expect(publish).toHaveBeenLastCalledWith({
    bestBid: 420_000,
    bestAsk: 550_000,
    verifiedAtMs: clock,
  });
  await vi.advanceTimersByTimeAsync(1_000);
  expect(publish).toHaveBeenLastCalledWith({
    bestBid: 400_000,
    bestAsk: 600_000,
    verifiedAtMs: clock + 1_000,
  });
  message(socket, {
    type: "M",
    topic: "predictTradingStatus/42",
    data: { marketId: 42, tradingStatus: "CANCEL_ONLY" },
  });
  expect(publish).toHaveBeenLastCalledWith(null);
  controller.abort();
  expect(socket.terminate).toHaveBeenCalledOnce();
});

it("reconnects and verifies the next socket after a rejected subscription or disconnect", async () => {
  const { controller, publish, socket } = start();
  socket.emit("open");
  message(socket, { type: "R", requestId: 1, success: false });
  expect(publish).toHaveBeenLastCalledWith(null);
  await vi.advanceTimersByTimeAsync(1_250);
  expect(sockets).toHaveLength(2);
  expect(fetchMock).not.toHaveBeenCalled();
  acknowledge(sockets[1]);
  await vi.advanceTimersByTimeAsync(0);
  expect(publish).toHaveBeenLastCalledWith(expect.objectContaining({ bestBid: 400_000 }));
  sockets[1].emit("close");
  expect(publish).toHaveBeenLastCalledWith(null);
  await vi.advanceTimersByTimeAsync(1_250);
  expect(sockets).toHaveLength(3);
  expect(fetchMock).toHaveBeenCalledTimes(2);
  controller.abort();
  await vi.advanceTimersByTimeAsync(60_000);
  expect(sockets).toHaveLength(3);
});
