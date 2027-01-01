import { createServer, type Server, type Socket } from "node:net";
import { chmodSync, existsSync, unlinkSync } from "node:fs";
import { Logger } from "../utils/logger.js";
import {
  PROTOCOL_MAX_PRICE,
  PROTOCOL_MIN_PRICE,
  PROTOCOL_LOT_SIZE,
  PROTOCOL_TICK_SIZE,
  assertProtocolPrice,
  assertProtocolSize,
} from "../utils/protocolPrice.js";
import type { FlattenOptions } from "./state.js";

const logger = new Logger("controlServer");

const MAX_NEAR_TICKS = Math.floor(
  (PROTOCOL_MAX_PRICE - PROTOCOL_MIN_PRICE) / (2 * PROTOCOL_TICK_SIZE),
);

type ControlRequest = {
  command?: string;
  nearTicks?: unknown;
  sellFloorTicks?: unknown;
  buyCeilingTicks?: unknown;
  maxLots?: unknown;
};

type ControlHandlers = {
  getStatus: () => Record<string, unknown>;
  setLadderNearTicks: (nearTicks: number | null) => void;
  flatten?: {
    start: (options: FlattenOptions) => void;
    status: () => Record<string, unknown>;
    resume: () => void;
  };
};

export type ControlServerOptions = ControlHandlers & {
  socketPath: string;
};

export type ControlServer = {
  close(): Promise<void>;
};

function serialize(value: unknown): string {
  return (
    JSON.stringify(value, (_key: string, nestedValue: unknown): unknown =>
      typeof nestedValue === "bigint" ? nestedValue.toString() : nestedValue,
    ) ?? "null"
  );
}

function parseFlattenOptions(request: ControlRequest): FlattenOptions {
  const { sellFloorTicks, buyCeilingTicks, maxLots } = request;
  if ((sellFloorTicks === undefined) === (buyCeilingTicks === undefined)) {
    throw new Error("specify exactly one of sellFloorTicks or buyCeilingTicks");
  }
  const ticks = sellFloorTicks === undefined ? buyCeilingTicks : sellFloorTicks;
  if (typeof ticks !== "number" || !Number.isSafeInteger(ticks) || ticks < 1) {
    throw new Error("flatten price limit must be a positive whole number of ticks");
  }
  if (typeof maxLots !== "number" || !Number.isSafeInteger(maxLots) || maxLots < 1) {
    throw new Error("maxLots must be a positive whole number");
  }
  const limitPrice = ticks * PROTOCOL_TICK_SIZE;
  const maxSize = maxLots * PROTOCOL_LOT_SIZE;
  assertProtocolPrice(limitPrice, "flatten price limit");
  assertProtocolSize(maxSize, "flatten maximum size");
  return { side: sellFloorTicks === undefined ? "buy" : "sell", limitPrice, maxSize };
}

function responseFor(
  request: ControlRequest,
  { getStatus, setLadderNearTicks, flatten }: ControlHandlers,
): Record<string, unknown> {
  const command = request.command ?? "status";
  if (command === "ladder-set") {
    const { nearTicks } = request;
    if (
      typeof nearTicks !== "number" ||
      !Number.isInteger(nearTicks) ||
      nearTicks < 1 ||
      nearTicks > MAX_NEAR_TICKS
    ) {
      throw new Error(`nearTicks must be an integer between 1 and ${MAX_NEAR_TICKS}`);
    }
    setLadderNearTicks(nearTicks);
    return { ladderNearTicksOverride: nearTicks };
  }
  if (command === "ladder-reset") {
    setLadderNearTicks(null);
    return { ladderNearTicksOverride: null };
  }
  if (command === "flatten-start" || command === "flatten-status" || command === "flatten-resume") {
    if (!flatten) throw new Error("flatten controls are not available");
    if (command === "flatten-start") flatten.start(parseFlattenOptions(request));
    else if (command === "flatten-resume") flatten.resume();
    return flatten.status();
  }

  const status = getStatus();
  if (command === "status" || command === "health") return status;
  if (command === "fair-value") {
    return {
      fairValue: status.fairValue ?? null,
      oracle: status.oracle ?? null,
      referencePrice: status.referencePrice ?? null,
    };
  }
  if (command === "quote") {
    return {
      quoteModel: status.quoteModel ?? null,
      ...(status.externalQuote !== undefined && { externalQuote: status.externalQuote }),
    };
  }
  throw new Error(`unknown command: ${command}`);
}

export function handleControlRequest(
  request: ControlRequest,
  handlers: ControlHandlers,
): { ok: true; data: Record<string, unknown> } | { ok: false; error: string } {
  try {
    return { ok: true, data: responseFor(request, handlers) };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function handleSocket(socket: Socket, handlers: ControlHandlers): void {
  let buffer = "";
  socket.setEncoding("utf8");

  socket.on("data", (chunk: string) => {
    buffer += chunk;
    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf("\n");
      if (!line) continue;

      try {
        const request = JSON.parse(line) as ControlRequest;
        socket.write(`${serialize(handleControlRequest(request, handlers))}\n`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        socket.write(`${serialize({ ok: false, error: message })}\n`);
      }
    }
  });
}

export async function startControlServer(options: ControlServerOptions): Promise<ControlServer> {
  if (existsSync(options.socketPath)) unlinkSync(options.socketPath);

  const server: Server = createServer((socket) => handleSocket(socket, options));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      chmodSync(options.socketPath, 0o600);
      resolve();
    });
  });

  logger.info("control server listening", { socketPath: options.socketPath });
  return {
    close: async () => {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
    },
  };
}
