import type { ExternalTopOfBook, QuoteMarket, TopOfBookFeed } from "./topOfBook.js";
import { startPredictQuoteSocket } from "./predictQuoteSocket.js";

const API_ROOT = "https://api.predict.fun/v1/markets";
const PRICE_SCALE = 1_000_000;
const MAX_TIMER_MS = 2_147_483_647;
const OPEN_MARKET_STATUSES = new Set([
  "REGISTERED",
  "UNPAUSED",
  "PRICE_PROPOSED",
  "PRICE_DISPUTED",
]);

export type PredictMarket = { marketId: number; outcome: "yes" | "no" };

export type PredictFeedOptions = {
  apiKey: string;
  pollMs: number;
  /** Stream best prices over WebSocket and use pollMs for REST verification. */
  websocket?: boolean;
  requestTimeoutMs?: number;
  /** Return a market only for an equivalent GammaSwap contract and epoch. */
  resolveMarket: (market: QuoteMarket) => PredictMarket | undefined;
};

class PredictRateLimit extends Error {
  constructor(readonly waitMs: number) {
    super("Predict.fun REST rate limit reached");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readPredictData(url: string, apiKey: string, signal: AbortSignal) {
  const response = await fetch(url, {
    headers: { "x-api-key": apiKey },
    signal,
    redirect: "error",
  });
  if (!response.ok) {
    // Release the response body before the next poll.
    void response.body?.cancel().catch(() => undefined);
    if (response.status === 429) {
      const reset = Number(response.headers.get("RateLimit-Reset") ?? NaN);
      throw new PredictRateLimit(
        Number.isFinite(reset) && reset > 0
          ? Math.min(MAX_TIMER_MS, Math.ceil(reset * 1_000))
          : 5_000,
      );
    }
    throw new Error(`Predict.fun REST returned HTTP ${response.status}`);
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || body.success !== true || !isRecord(body.data)) {
    throw new Error("Invalid Predict.fun response");
  }
  return body.data;
}

function decodePrice(level: unknown): number | null {
  if (level === undefined || level === null) return null;
  const price: unknown = Array.isArray(level)
    ? level[0]
    : isRecord(level)
      ? level.price
      : undefined;
  if (typeof price !== "number" || !Number.isFinite(price) || price < 0 || price > 1) {
    throw new Error("Invalid Predict.fun quote price");
  }
  return Math.round(price * PRICE_SCALE);
}

function normalizeQuote(
  market: PredictMarket,
  data: unknown,
  verifiedAtMs: number,
): ExternalTopOfBook {
  if (!isRecord(data) || data.marketId !== market.marketId)
    throw new Error("Unexpected Predict.fun quote market ID");
  const bid = decodePrice(data.bestBid);
  const ask = decodePrice(data.bestAsk);
  if (bid !== null && ask !== null && bid > ask) throw new Error("Crossed Predict.fun quote");
  return market.outcome === "yes"
    ? { bestBid: bid, bestAsk: ask, verifiedAtMs }
    : {
        bestBid: ask === null ? null : PRICE_SCALE - ask,
        bestAsk: bid === null ? null : PRICE_SCALE - bid,
        verifiedAtMs,
      };
}

async function readQuote(
  market: PredictMarket,
  apiKey: string,
  signal: AbortSignal,
): Promise<ExternalTopOfBook | null> {
  const url = `${API_ROOT}/${market.marketId}`;
  const metadata = await readPredictData(url, apiKey, signal);
  signal.throwIfAborted();
  if (metadata.id !== market.marketId) throw new Error("Unexpected Predict.fun market ID");
  if (
    metadata.tradingStatus !== "OPEN" ||
    typeof metadata.status !== "string" ||
    !OPEN_MARKET_STATUSES.has(metadata.status)
  )
    return null;

  // Use the time of the read request so network latency counts toward snapshot age.
  const verifiedAtMs = Date.now();
  return normalizeQuote(
    market,
    await readPredictData(`${url}/quote`, apiKey, signal),
    verifiedAtMs,
  );
}

export function createPredictTopOfBookFeed(options: PredictFeedOptions): TopOfBookFeed {
  const { apiKey, pollMs, requestTimeoutMs = 5_000, resolveMarket, websocket = false } = options;
  if (!apiKey.trim()) throw new Error("Predict.fun API key is required");
  for (const [name, value] of Object.entries({ pollMs, requestTimeoutMs })) {
    if (!Number.isInteger(value) || value < 1 || value > MAX_TIMER_MS) {
      throw new Error(`${name} must be a positive timer interval in milliseconds`);
    }
  }

  return {
    start(target, publish, signal) {
      if (signal.aborted) return;
      const market = resolveMarket(target);
      if (!market) {
        publish(null);
        return;
      }
      if (
        !Number.isSafeInteger(market.marketId) ||
        market.marketId < 0 ||
        (market.outcome !== "yes" && market.outcome !== "no")
      ) {
        throw new Error("Invalid Predict.fun market mapping");
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      let request: AbortController | undefined;
      let connected = !websocket;
      let generation = 0;
      let statusRevision = 0;
      const blockedStatus = new Set<"status" | "tradingStatus">();
      let streamQuote: ExternalTopOfBook | undefined;
      let verified = false;
      let retryAfter = 0;
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          request?.abort();
        },
        { once: true },
      );

      const schedulePoll = (delay: number): void => {
        if (!connected || request || signal.aborted) return;
        clearTimeout(timer);
        timer = setTimeout(() => void poll(), Math.max(delay, retryAfter - Date.now()));
      };

      const poll = async (): Promise<void> => {
        if (signal.aborted || !connected) return;
        const startedGeneration = generation;
        const startedStatus = statusRevision;
        const startedQuote = streamQuote;
        request = new AbortController();
        const timeout = setTimeout(() => request?.abort(), requestTimeoutMs);
        let quote: ExternalTopOfBook | null = null;
        let delay = pollMs;
        try {
          quote = await readQuote(market, apiKey, request.signal);
        } catch (error) {
          if (error instanceof PredictRateLimit) {
            retryAfter = Date.now() + error.waitMs;
            delay = Math.max(delay, error.waitMs);
          }
        } finally {
          clearTimeout(timeout);
          request = undefined;
        }
        if (signal.aborted) return;
        if (generation !== startedGeneration) {
          schedulePoll(0);
          return;
        }
        if (startedStatus === statusRevision) {
          verified = quote !== null && blockedStatus.size === 0;
          // A REST request that overlapped a stream update must not overwrite it.
          publish(
            verified ? (streamQuote !== startedQuote ? (streamQuote ?? quote) : quote) : null,
          );
        }
        schedulePoll(delay);
      };

      if (!websocket) {
        void poll();
        return;
      }

      startPredictQuoteSocket(market.marketId, apiKey, signal, {
        ready() {
          connected = true;
          schedulePoll(0);
        },
        unavailable() {
          connected = false;
          generation++;
          verified = false;
          streamQuote = undefined;
          blockedStatus.clear();
          clearTimeout(timer);
          request?.abort();
          publish(null);
        },
        quote(data) {
          streamQuote = normalizeQuote(market, data, Date.now());
          if (verified) publish(streamQuote);
        },
        status(data, field) {
          if (
            !isRecord(data) ||
            data.marketId !== market.marketId ||
            typeof data[field] !== "string"
          ) {
            throw new Error("Invalid Predict.fun market status update");
          }
          const open =
            field === "status" ? OPEN_MARKET_STATUSES.has(data[field]) : data[field] === "OPEN";
          if (open) blockedStatus.delete(field);
          else blockedStatus.add(field);
          statusRevision++;
          verified = false;
          publish(null);
        },
      });
    },
  };
}
