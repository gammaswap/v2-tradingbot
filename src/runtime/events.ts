import type { WebSocketMarketUpdate } from "@gammaswap/v2-exchange-sdk";

export type RuntimeEvent =
  | { type: "market"; update: WebSocketMarketUpdate }
  | { type: "market-disconnected" }
  | { type: "market-resync"; reason: string }
  | { type: "newer-epoch-observed"; epoch: bigint }
  | { type: "market-resolved"; epoch: bigint }
  | { type: "book-price-changed"; assetId: bigint; epoch: bigint }
  | { type: "own-order-changed"; epoch: bigint; trade: boolean }
  | { type: "oracle-state-changed" }
  | { type: "quote-settings-changed" }
  | { type: "external-top-of-book-changed" }
  | { type: "flatten-changed" };

export class RuntimeEventQueue {
  private readonly events: RuntimeEvent[] = [];
  private waiter: (() => void) | null = null;

  publish(event: RuntimeEvent): void {
    this.events.push(event);
    this.wake();
  }

  wake(): void {
    this.waiter?.();
    this.waiter = null;
  }

  drain(): RuntimeEvent[] {
    return this.events.splice(0);
  }

  async wait(timeoutMs: number): Promise<void> {
    if (this.events.length > 0) return;

    await new Promise<void>((resolve) => {
      this.waiter = resolve;
      setTimeout(
        () => {
          if (this.waiter === resolve) {
            this.waiter = null;
            resolve();
          }
        },
        Math.max(0, timeoutMs),
      );
    });
  }
}
