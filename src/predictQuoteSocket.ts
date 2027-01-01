import WebSocket from "ws";

type SocketHandlers = {
  ready(): void;
  unavailable(): void;
  quote(data: unknown): void;
  status(data: unknown, field: "status" | "tradingStatus"): void;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function startPredictQuoteSocket(
  marketId: number,
  apiKey: string,
  signal: AbortSignal,
  handlers: SocketHandlers,
): void {
  const topics = [
    `predictTopOfBook/${marketId}`,
    `predictTradingStatus/${marketId}`,
    `predictMarketStatus/${marketId}`,
  ];
  let socket: WebSocket | undefined;
  let reconnect: ReturnType<typeof setTimeout> | undefined;
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let retryMs = 1_000;

  function scheduleReconnect(): void {
    if (signal.aborted) return;
    reconnect = setTimeout(connect, retryMs + Math.floor(Math.random() * 250));
    retryMs = Math.min(retryMs * 2, 30_000);
  }

  function connect(): void {
    if (signal.aborted) return;
    let connection: WebSocket;
    try {
      connection = new WebSocket("wss://ws.predict.fun/ws", {
        headers: { "x-api-key": apiKey },
        perMessageDeflate: true,
        maxPayload: 8 * 1024,
      });
    } catch {
      scheduleReconnect();
      return;
    }
    socket = connection;
    const acknowledgements = new Set([1, 2, 3]);

    function disconnect(): void {
      if (socket !== connection) return;
      socket = undefined;
      clearTimeout(watchdog);
      connection.terminate();
      if (signal.aborted) return;
      handlers.unavailable();
      scheduleReconnect();
    }

    function armWatchdog(ms: number): void {
      clearTimeout(watchdog);
      watchdog = setTimeout(disconnect, ms);
    }

    connection.on("error", disconnect);
    connection.on("close", disconnect);
    armWatchdog(10_000);
    connection.on("open", () => {
      if (socket !== connection || signal.aborted) return;
      topics.forEach((topic, index) => {
        connection.send(
          JSON.stringify({ method: "subscribe", requestId: index + 1, params: [topic] }),
        );
      });
    });
    connection.on("message", (raw) => {
      if (socket !== connection || signal.aborted) return;
      try {
        const payload = Array.isArray(raw) ? Buffer.concat(raw) : raw;
        const bytes = payload instanceof ArrayBuffer ? Buffer.from(payload) : payload;
        const message: unknown = JSON.parse(bytes.toString("utf8"));
        if (!isRecord(message)) return disconnect();

        const { type, requestId, success, topic, data } = message;
        if (type === "R" && typeof requestId === "number" && acknowledgements.has(requestId)) {
          if (success !== true) return disconnect();
          acknowledgements.delete(requestId);
          if (acknowledgements.size === 0) {
            retryMs = 1_000;
            armWatchdog(35_000);
            handlers.ready();
          }
          return;
        }
        if (type !== "M") return;
        if (topic === "heartbeat") {
          if (typeof data !== "number" || !Number.isSafeInteger(data)) return disconnect();
          connection.send(JSON.stringify({ method: "heartbeat", data }));
          if (acknowledgements.size === 0) armWatchdog(35_000);
        } else if (topic === "system" && isRecord(data) && data.event === "reconnect") {
          disconnect();
        } else if (topic === topics[0]) {
          handlers.quote(data);
        } else if (topic === topics[1]) {
          handlers.status(data, "tradingStatus");
        } else if (topic === topics[2]) {
          handlers.status(data, "status");
        }
      } catch {
        disconnect();
      }
    });
  }

  signal.addEventListener(
    "abort",
    () => {
      clearTimeout(reconnect);
      clearTimeout(watchdog);
      const connection = socket;
      socket = undefined;
      connection?.terminate();
    },
    { once: true },
  );
  connect();
}
