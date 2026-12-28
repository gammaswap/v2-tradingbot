export type QuoteMarket = {
  assetId: string;
  epoch: bigint;
  /** Expiration in Unix seconds. */
  expiration: bigint;
};

export type ExternalTopOfBook = {
  /** Integer protocol prices on the 0–1,000,000 scale, before tick rounding. */
  bestBid: number | null;
  bestAsk: number | null;
  /** Local Unix milliseconds when the market snapshot was last verified. */
  verifiedAtMs: number;
};

export interface TopOfBookFeed {
  /** Start background work, publish null when unavailable, and clean up on abort. */
  start(
    market: QuoteMarket,
    publish: (quote: ExternalTopOfBook | null) => void,
    signal: AbortSignal,
  ): void;
}

export type ExternalQuoteFilter = {
  feed: TopOfBookFeed;
  bufferTicks: number;
  staleAfterMs: number;
};
