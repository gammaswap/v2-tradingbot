import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleControlRequest } from "../src/runtime/controlServer.js";

const { connect } = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("node:net", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:net")>()),
  connect,
}));

describe("bot CLI", () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;
  const setLadderNearTicks = vi.fn();
  const flatten = { start: vi.fn(), status: vi.fn(), resume: vi.fn() };
  const handlers = { getStatus: () => ({ running: true }), setLadderNearTicks, flatten };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("CONTROL_SOCKET_DIR", "/tmp/test-bot-sockets");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    setLadderNearTicks.mockReset();
    flatten.start.mockReset();
    flatten.status.mockReset().mockReturnValue({ phase: "draining" });
    flatten.resume.mockReset();
    connect.mockReset().mockImplementation(() => {
      const socket = new EventEmitter();
      return Object.assign(socket, {
        setEncoding: vi.fn(),
        end: vi.fn(),
        write: (line: string) => {
          const response = handleControlRequest(JSON.parse(line), handlers);
          queueMicrotask(() => socket.emit("data", `${JSON.stringify(response)}\n`));
        },
      });
    });
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  async function runCli(...args: string[]) {
    process.argv = [...originalArgv.slice(0, 2), ...args, "--bot", "maker1"];
    await import("../src/cli.js");
  }

  it.each([
    { args: ["ladder", "set", "--near-ticks", "10"], override: 10 },
    { args: ["ladder", "reset"], override: null },
  ])("applies $args and prints the active override", async ({ args, override }) => {
    await runCli(...args);

    expect(connect).toHaveBeenCalledWith("/tmp/test-bot-sockets/gammaswap-maker1-bot.sock");
    expect(setLadderNearTicks).toHaveBeenCalledExactlyOnceWith(override);
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({ ladderNearTicksOverride: override }, null, 2),
    );
  });

  it("rejects malformed spacing before connecting", async () => {
    await runCli("ladder", "set", "--near-ticks", "1.5");

    expect(connect).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("--near-ticks must be a positive whole number");
    expect(process.exitCode).toBe(1);
  });

  it("prints the server error for out-of-range spacing", async () => {
    await runCli("ladder", "set", "--near-ticks", "500");

    expect(setLadderNearTicks).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith("nearTicks must be an integer between 1 and 499");
    expect(process.exitCode).toBe(1);
  });

  it("still sends status queries", async () => {
    await runCli("status");

    expect(setLadderNearTicks).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ running: true }, null, 2));
  });

  it.each([
    { flag: "--sell-floor-ticks", side: "sell" },
    { flag: "--buy-ceiling-ticks", side: "buy" },
  ])("sends a flatten start request with $flag", async ({ flag, side }) => {
    await runCli("flatten", "start", flag, "450", "--max-lots", "2");

    expect(flatten.start).toHaveBeenCalledExactlyOnceWith({
      side,
      limitPrice: 450_000,
      maxSize: 2_000_000,
    });
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ phase: "draining" }, null, 2));
  });

  it("rejects a flatten start with both price limits before connecting", async () => {
    await runCli(
      "flatten",
      "start",
      "--sell-floor-ticks",
      "400",
      "--buy-ceiling-ticks",
      "600",
      "--max-lots",
      "2",
    );

    expect(connect).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it("reads flatten status without changing the mode", async () => {
    await runCli("flatten", "status");

    expect(flatten.start).not.toHaveBeenCalled();
    expect(flatten.resume).not.toHaveBeenCalled();
    expect(console.log).toHaveBeenCalledWith(JSON.stringify({ phase: "draining" }, null, 2));
  });

  it("reports a refused resume and exits with an error", async () => {
    flatten.resume.mockImplementationOnce(() => {
      throw new Error("outstanding close order");
    });
    await runCli("flatten", "resume");

    expect(flatten.resume).toHaveBeenCalledOnce();
    expect(console.error).toHaveBeenCalledWith("outstanding close order");
    expect(process.exitCode).toBe(1);
  });
});
