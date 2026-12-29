import type { ExternalTopOfBook, QuoteMarket, TopOfBookFeed } from "./topOfBook.js";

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
  if (
    !isRecord(level) ||
    typeof level.price !== "number" ||
    !Number.isFinite(level.price) ||
    level.price < 0 ||
    level.price > 1
  ) {
    throw new Error("Invalid Predict.fun quote price");
  }
  return Math.round(level.price * PRICE_SCALE);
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
  const quote = await readPredictData(`${url}/quote`, apiKey, signal);
  if (quote.marketId !== market.marketId) throw new Error("Unexpected Predict.fun quote market ID");
  const bid = decodePrice(quote.bestBid);
  const ask = decodePrice(quote.bestAsk);
  if (bid !== null && ask !== null && bid > ask) throw new Error("Crossed Predict.fun quote");

  return market.outcome === "yes"
    ? { bestBid: bid, bestAsk: ask, verifiedAtMs }
    : {
        bestBid: ask === null ? null : PRICE_SCALE - ask,
        bestAsk: bid === null ? null : PRICE_SCALE - bid,
        verifiedAtMs,
      };
}

export function createPredictTopOfBookFeed(options: PredictFeedOptions): TopOfBookFeed {
  const { apiKey, pollMs, requestTimeoutMs = 5_000, resolveMarket } = options;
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
      signal.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          request?.abort();
        },
        { once: true },
      );

      const poll = async (): Promise<void> => {
        if (signal.aborted) return;
        request = new AbortController();
        const timeout = setTimeout(() => request?.abort(), requestTimeoutMs);
        let quote: ExternalTopOfBook | null = null;
        let delay = pollMs;
        try {
          quote = await readQuote(market, apiKey, request.signal);
        } catch (error) {
          if (error instanceof PredictRateLimit) delay = Math.max(delay, error.waitMs);
        } finally {
          clearTimeout(timeout);
          request = undefined;
        }
        if (signal.aborted) return;
        publish(quote);
        if (!signal.aborted) timer = setTimeout(() => void poll(), delay);
      };

      void poll();
    },
  };
}
