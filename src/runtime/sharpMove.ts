import { setTimeout as delay } from "node:timers/promises";
import { inspect } from "node:util";
import { ZeroHash, type Wallet } from "ethers";
import { apiCancelOrder } from "../api/api.js";
import { Logger } from "../utils/logger.js";
import { PROTOCOL_TICK_SIZE } from "../utils/protocolPrice.js";
import { errorMessage } from "../utils/utils.js";
import {
  RUNTIME_CFG as CFG,
  RUNTIME_ORDER_INTENTS as INTENTS,
  RUNTIME_STATE as STATE,
} from "./context.js";
import type { SharpMovePause } from "./state.js";
import { isEpochResolved } from "./tradingGuards.js";

const logger = new Logger("sharpMove");
const RETRY_MS = 1_000;

export class SharpMoveProtection {
  private readonly controller = new AbortController();
  private readonly tasks = new Set<Promise<void>>();

  constructor(private readonly wallet: Wallet) {}

  onFairValue(price: number): void {
    if (this.controller.signal.aborted || CFG.IS_TAKER || CFG.QUOTE_SHARP_MOVE_TICKS === 0) return;
    const epoch = STATE.epoch;
    if (isEpochResolved(STATE, epoch)) return;
    const now = Date.now();
    const current = STATE.sharpMovePause;
    if (current?.epoch === epoch) {
      if (
        Math.abs(price - current.quietAnchorPrice) >=
        CFG.QUOTE_REPRICE_TICKS * PROTOCOL_TICK_SIZE
      ) {
        current.quietAnchorPrice = price;
        current.quietUntil = now + CFG.QUOTE_RESUME_QUIET_MS;
      }
      return;
    }

    const reference = STATE.makerQuoteReference;
    if (
      reference?.epoch !== epoch ||
      Math.abs(price - reference.price) < CFG.QUOTE_SHARP_MOVE_TICKS * PROTOCOL_TICK_SIZE
    )
      return;

    const pause: SharpMovePause = {
      epoch,
      quietAnchorPrice: price,
      quietUntil: now + CFG.QUOTE_RESUME_QUIET_MS,
      sweepInFlight: false,
      needsSweep: false,
      nextSweepAt: now,
      sweepCount: 0,
      nextVerificationAt: now,
    };
    STATE.sharpMovePause = pause;
    logger.info("sharp fair-value move, cancelling maker quotes", {
      epoch,
      reference: reference.price,
      price,
    });
    this.requestSweep();
  }

  requestSweep(): void {
    const pause = STATE.sharpMovePause;
    if (!pause || !this.isCurrent(pause) || pause.needsSweep) return;
    pause.needsSweep = true;
    if (pause.sweepInFlight) return;
    const task = this.sweep(pause).finally(() => this.tasks.delete(task));
    this.tasks.add(task);
  }

  private isCurrent(pause: SharpMovePause): boolean {
    return (
      !this.controller.signal.aborted &&
      STATE.sharpMovePause === pause &&
      STATE.epoch === pause.epoch &&
      !isEpochResolved(STATE, pause.epoch)
    );
  }

  private async sweep(pause: SharpMovePause): Promise<void> {
    while (this.isCurrent(pause) && pause.needsSweep) {
      const wait = pause.nextSweepAt - Date.now();
      if (wait > 0) {
        try {
          await delay(wait, undefined, { signal: this.controller.signal });
        } catch (error) {
          if (!this.controller.signal.aborted) throw error;
        }
        if (!this.isCurrent(pause)) return;
      }
      pause.sweepCount++;
      pause.needsSweep = false;
      pause.sweepInFlight = true;
      try {
        const { data } = await apiCancelOrder(
          this.wallet,
          pause.epoch,
          ZeroHash,
          INTENTS.nextNonce(),
        );

        const status =
          data && typeof data === "object" && "status" in data ? data.status : undefined;
        // Both responses allow reconciliation to check whether any orders remain.
        if (status !== "CANCELLED" && status !== "CANCEL_FAILED") {
          const description =
            status == null ? "no status" : typeof status === "string" ? status : inspect(status);
          throw new Error(`cancel-all returned ${description}`);
        }
      } catch (error) {
        if (this.isCurrent(pause)) {
          pause.needsSweep = true;
          logger.warn("sharp-move cancel-all failed:", errorMessage(error));
        }
      } finally {
        pause.sweepInFlight = false;
        pause.nextSweepAt = Date.now() + RETRY_MS;
      }
    }
  }

  async stop(): Promise<void> {
    this.controller.abort();
    await Promise.all(this.tasks);
  }
}
