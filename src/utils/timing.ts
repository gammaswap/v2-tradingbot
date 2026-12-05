import { performance } from "node:perf_hooks";
import type { Logger } from "./logger.js";

let nextTimingId = 0;

export async function measureAsync<T>(
  logger: Logger,
  operation: string,
  details: Record<string, unknown>,
  run: () => Promise<T>,
  summarize?: (result: T) => Record<string, unknown>,
): Promise<T> {
  const fields = {
    ...details,
    operation,
    timingId: ++nextTimingId,
  };
  const started = performance.now();

  logger.debug("operation started", fields);

  try {
    const result = await run();

    logger.debug("operation finished", {
      ...fields,
      ...summarize?.(result),
      durationMs: Math.round(performance.now() - started),
      outcome: "returned",
    });

    return result;
  } catch (error) {
    logger.warn("operation finished", {
      ...fields,
      durationMs: Math.round(performance.now() - started),
      outcome: "threw",
    });

    throw error;
  }
}
