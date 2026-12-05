import { performance } from "node:perf_hooks";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Logger } from "../src/utils/logger.js";
import { measureAsync } from "../src/utils/timing.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function logging() {
  const logger = new Logger("timing.test");
  const debug = vi.spyOn(logger, "debug").mockImplementation(() => undefined);
  const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
  return { logger, debug, warn };
}

describe("measureAsync", () => {
  it("preserves the result and records elapsed time and result metadata", async () => {
    const { logger, debug, warn } = logging();
    vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(125.6);
    const result = { status: "REJECTED" };
    const run = vi.fn().mockResolvedValue(result);

    await expect(
      measureAsync(logger, "place-order", { epoch: "4" }, run, (response) => ({
        exchangeStatus: response.status,
      })),
    ).resolves.toBe(result);

    expect(run).toHaveBeenCalledOnce();
    expect(debug.mock.calls[0]).toEqual([
      "operation started",
      { operation: "place-order", epoch: "4", timingId: expect.any(Number) },
    ]);
    expect(debug.mock.calls[1]).toEqual([
      "operation finished",
      {
        ...(debug.mock.calls[0][1] as Record<string, unknown>),
        durationMs: 26,
        exchangeStatus: "REJECTED",
        outcome: "returned",
      },
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves error identity with a synchronous throw=%s", async (sync) => {
    const { logger, debug, warn } = logging();
    vi.spyOn(performance, "now").mockReturnValueOnce(100).mockReturnValueOnce(140);
    const error = new Error("network failure");
    const summarize = vi.fn();
    const run = () => {
      if (sync) throw error;
      return Promise.reject(error);
    };

    await expect(measureAsync(logger, "http", {}, run, summarize)).rejects.toBe(error);

    expect(warn).toHaveBeenCalledExactlyOnceWith("operation finished", {
      ...(debug.mock.calls[0][1] as Record<string, unknown>),
      durationMs: 40,
      outcome: "threw",
    });
    expect(debug).toHaveBeenCalledOnce();
    expect(summarize).not.toHaveBeenCalled();
  });

  it("keeps independent IDs and durations for overlapping operations", async () => {
    const { logger, debug } = logging();
    vi.spyOn(performance, "now")
      .mockReturnValueOnce(0)
      .mockReturnValueOnce(10)
      .mockReturnValueOnce(20)
      .mockReturnValueOnce(50);
    let resolveFirst!: (value: string) => void;
    const first = measureAsync(
      logger,
      "http",
      { path: "/first" },
      () =>
        new Promise<string>((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const second = measureAsync(logger, "http", { path: "/second" }, async () => "second");
    await expect(second).resolves.toBe("second");
    resolveFirst("first");
    await expect(first).resolves.toBe("first");

    const firstFields = debug.mock.calls[0][1] as Record<string, unknown>;
    const secondFields = debug.mock.calls[1][1] as Record<string, unknown>;
    expect(firstFields.timingId).not.toBe(secondFields.timingId);
    expect(debug.mock.calls[2]).toEqual([
      "operation finished",
      { ...secondFields, durationMs: 10, outcome: "returned" },
    ]);
    expect(debug.mock.calls[3]).toEqual([
      "operation finished",
      { ...firstFields, durationMs: 50, outcome: "returned" },
    ]);
  });
});
