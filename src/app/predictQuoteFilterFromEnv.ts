import { createPredictTopOfBookFeed, type PredictMarket } from "../predictTopOfBook.js";
import type { ExternalQuoteFilter } from "../topOfBook.js";
import { Logger } from "../utils/logger.js";

const logger = new Logger("predictQuoteFilter");

function readFlag(env: NodeJS.ProcessEnv, name: string): boolean {
  const value = env[name] ?? "false";
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`${name} must be true or false`);
}

function readInt(env: NodeJS.ProcessEnv, name: string, fallback: number, min: number): number {
  const raw = env[name] ?? String(fallback);
  const value = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < min) {
    throw new Error(`${name} must be an integer of at least ${min}`);
  }
  return value;
}

function readMarketMap(raw: string | undefined): Map<string, PredictMarket> {
  let entries: unknown;
  try {
    entries = JSON.parse(raw ?? "null");
  } catch {
    throw new Error("PREDICT_MARKET_MAP must be valid JSON");
  }
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new Error("PREDICT_MARKET_MAP must contain at least one entry");
  }

  const markets = new Map<string, PredictMarket>();
  for (const entry of entries as unknown[]) {
    if (entry === null || typeof entry !== "object") {
      throw new Error("Invalid PREDICT_MARKET_MAP entry");
    }
    const { expiration, marketId, outcome } = entry as Record<string, unknown>;
    if (
      typeof expiration !== "string" ||
      !/^[1-9]\d*$/.test(expiration) ||
      typeof marketId !== "number" ||
      !Number.isSafeInteger(marketId) ||
      marketId <= 0 ||
      (outcome !== "yes" && outcome !== "no")
    ) {
      throw new Error(
        "Invalid PREDICT_MARKET_MAP entry: expected an expiration in Unix seconds, a positive market ID, and a yes or no outcome",
      );
    }
    if (markets.has(expiration)) {
      throw new Error(`Duplicate Predict.fun mapping for expiration ${expiration}`);
    }
    markets.set(expiration, { marketId, outcome });
  }
  return markets;
}

export function createPredictQuoteFilterFromEnv(
  env: NodeJS.ProcessEnv,
  assetId: string,
  isTaker: boolean,
): ExternalQuoteFilter | undefined {
  if (!readFlag(env, "PREDICT_QUOTE_FILTER_ENABLED")) return undefined;
  if (isTaker) throw new Error("Predict.fun quote filtering requires a maker profile");

  const apiKey = env.PREDICT_API_KEY?.trim();
  if (!apiKey) throw new Error("PREDICT_API_KEY is required when the filter is enabled");

  const markets = readMarketMap(env.PREDICT_MARKET_MAP);
  const mappedAssetId = BigInt(assetId).toString();
  return {
    bufferTicks: readInt(env, "PREDICT_BUFFER_TICKS", 1, 0),
    staleAfterMs: readInt(env, "PREDICT_STALE_AFTER_MS", 4_000, 1),
    feed: createPredictTopOfBookFeed({
      apiKey,
      websocket: readFlag(env, "PREDICT_WEBSOCKET"),
      pollMs: readInt(env, "PREDICT_POLL_MS", 1_000, 1),
      requestTimeoutMs: readInt(env, "PREDICT_REQUEST_TIMEOUT_MS", 2_000, 1),
      resolveMarket(target) {
        const expiration = target.expiration.toString();
        const market = target.assetId === mappedAssetId ? markets.get(expiration) : undefined;
        const round = { assetId: target.assetId, epoch: target.epoch.toString(), expiration };
        if (market) logger.info("selected Predict.fun market", { ...round, ...market });
        else logger.warn("no Predict.fun market mapping for GammaSwap round", round);
        return market;
      },
    }),
  };
}
