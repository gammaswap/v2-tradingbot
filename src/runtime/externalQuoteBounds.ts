import type { ExternalQuoteFilter, ExternalTopOfBook } from "../topOfBook.js";
import type { Side } from "../config/config.js";
import { PROTOCOL_TICK_SIZE } from "../utils/protocolPrice.js";
import { roundToTick } from "../utils/utils.js";

export type ExternalQuoteBounds = {
  maxBid: number | null;
  minAsk: number | null;
};

export function permitsExternalQuote(
  bounds: ExternalQuoteBounds | undefined,
  side: Side,
  price: number,
): boolean {
  if (!bounds) return true;
  return side === "buy"
    ? bounds.maxBid !== null && price <= bounds.maxBid
    : bounds.minAsk !== null && price >= bounds.minAsk;
}

export function getExternalQuoteBounds(
  filter: ExternalQuoteFilter | undefined,
  quote: ExternalTopOfBook | null,
  now: number,
): ExternalQuoteBounds | undefined {
  if (!filter) return undefined;
  if (!quote || now - quote.verifiedAtMs >= filter.staleAfterMs) {
    return { maxBid: null, minAsk: null };
  }

  const buffer = filter.bufferTicks * PROTOCOL_TICK_SIZE;
  return {
    maxBid: quote.bestBid === null ? null : roundToTick(quote.bestBid - buffer, "buy"),
    minAsk: quote.bestAsk === null ? null : roundToTick(quote.bestAsk + buffer, "sell"),
  };
}
