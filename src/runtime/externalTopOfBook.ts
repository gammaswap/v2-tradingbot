import type { ExternalQuoteFilter, ExternalTopOfBook, QuoteMarket } from "../topOfBook.js";
import { Logger } from "../utils/logger.js";
import type { RuntimeEventQueue } from "./events.js";
import type { RuntimeState } from "./state.js";
import { canTradeCurrentAsset } from "./tradingGuards.js";

const logger = new Logger("externalTopOfBook");

function isValidPrice(price: number | null): boolean {
  return price === null || (Number.isSafeInteger(price) && price >= 0 && price <= 1_000_000);
}

export class ExternalTopOfBookSubscription {
  private subscription?: { market: QuoteMarket; controller: AbortController };

  constructor(
    private readonly filter: ExternalQuoteFilter,
    private readonly state: RuntimeState,
    private readonly queue: RuntimeEventQueue,
  ) {}

  syncMarket(): void {
    const asset = this.state.asset;
    if (!asset || !canTradeCurrentAsset(this.state)) {
      this.close();
      return;
    }

    const market = {
      assetId: asset.assetId.toString(),
      epoch: asset.epoch,
      expiration: asset.expiration,
    };
    const previous = this.subscription?.market;
    if (
      previous?.assetId === market.assetId &&
      previous.epoch === market.epoch &&
      previous.expiration === market.expiration
    )
      return;

    this.close();
    const controller = new AbortController();
    this.subscription = { market, controller };
    try {
      this.filter.feed.start(
        market,
        (quote) => {
          const current = this.state.asset;
          if (
            controller.signal.aborted ||
            current?.assetId.toString() !== market.assetId ||
            current.epoch !== market.epoch ||
            current.expiration !== market.expiration ||
            !canTradeCurrentAsset(this.state)
          )
            return;
          this.publish(quote);
        },
        controller.signal,
      );
    } catch (error) {
      controller.abort();
      this.publish(null);
      logger.warn("external top-of-book feed failed to start", error);
    }
  }

  nextExpiryAt(): number {
    const quote = this.state.externalTopOfBook;
    return quote === null ? Infinity : quote.verifiedAtMs + this.filter.staleAfterMs;
  }

  expire(): void {
    if (this.nextExpiryAt() <= Date.now()) this.publish(null);
  }

  close(): void {
    this.subscription?.controller.abort();
    this.subscription = undefined;
    this.publish(null);
  }

  private publish(quote: ExternalTopOfBook | null): void {
    const now = Date.now();
    if (
      quote &&
      (!isValidPrice(quote.bestBid) ||
        !isValidPrice(quote.bestAsk) ||
        (quote.bestBid !== null && quote.bestAsk !== null && quote.bestBid > quote.bestAsk) ||
        !Number.isSafeInteger(quote.verifiedAtMs) ||
        quote.verifiedAtMs <= 0 ||
        quote.verifiedAtMs > now ||
        now - quote.verifiedAtMs >= this.filter.staleAfterMs)
    ) {
      quote = null;
    }

    const previous = this.state.externalTopOfBook;
    if (quote && previous && quote.verifiedAtMs < previous.verifiedAtMs) return;
    const previousUsable = this.nextExpiryAt() > now ? previous : null;
    this.state.externalTopOfBook = quote ? { ...quote } : null;
    if (
      (quote === null && previous !== null) ||
      quote?.bestBid !== previousUsable?.bestBid ||
      quote?.bestAsk !== previousUsable?.bestAsk
    ) {
      this.queue.publish({ type: "external-top-of-book-changed" });
    }
  }
}
