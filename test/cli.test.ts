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
  const handlers = { getStatus: () => ({ running: true }), setLadderNearTicks };

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv("CONTROL_SOCKET_DIR", "/tmp/test-bot-sockets");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    setLadderNearTicks.mockReset();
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
});
