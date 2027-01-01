import { connect } from "node:net";
import { parseArgs } from "node:util";

type Request = {
  command: string;
  nearTicks?: number;
  sellFloorTicks?: number;
  buyCeilingTicks?: number;
  maxLots?: number;
};

type Response = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
};

const usage = `Usage:
  pnpm bot <status|quote|fair-value|health> --bot <name>
  pnpm bot ladder set --near-ticks <integer> --bot <name>
  pnpm bot ladder reset --bot <name>
  pnpm bot flatten start (--sell-floor-ticks <integer> | --buy-ceiling-ticks <integer>) --max-lots <integer> --bot <name>
  pnpm bot flatten <status|resume> --bot <name>`;

function socketPath(botName: string): string {
  const normalized = botName.endsWith("-bot") ? botName : `${botName}-bot`;
  return process.env.CONTROL_SOCKET_DIR
    ? `${process.env.CONTROL_SOCKET_DIR}/gammaswap-${normalized}.sock`
    : `/tmp/gammaswap-${normalized}.sock`;
}

function readPositiveInteger(option: string, value: string | undefined): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${option} must be a positive whole number`);
  }
  return number;
}

function readCommand(): { request: Request; bot: string } {
  const { positionals, values } = parseArgs({
    options: {
      bot: { type: "string" },
      "near-ticks": { type: "string" },
      "sell-floor-ticks": { type: "string" },
      "buy-ceiling-ticks": { type: "string" },
      "max-lots": { type: "string" },
    },
    allowPositionals: true,
  });
  const {
    bot,
    "near-ticks": ticks,
    "sell-floor-ticks": sellFloor,
    "buy-ceiling-ticks": buyCeiling,
    "max-lots": lots,
  } = values;
  const [command = "status", action, ...extra] = positionals;
  if (!bot) throw new Error("--bot is required");

  const hasFlattenOptions =
    sellFloor !== undefined || buyCeiling !== undefined || lots !== undefined;
  if (command === "flatten" && action === "start" && extra.length === 0 && ticks === undefined) {
    if ((sellFloor === undefined) === (buyCeiling === undefined)) {
      throw new Error("specify exactly one of --sell-floor-ticks or --buy-ceiling-ticks");
    }
    const limit =
      sellFloor === undefined
        ? { buyCeilingTicks: readPositiveInteger("--buy-ceiling-ticks", buyCeiling) }
        : { sellFloorTicks: readPositiveInteger("--sell-floor-ticks", sellFloor) };
    return {
      request: {
        command: "flatten-start",
        ...limit,
        maxLots: readPositiveInteger("--max-lots", lots),
      },
      bot,
    };
  }
  if (hasFlattenOptions) throw new Error("closing price and size options require flatten start");
  if (
    command === "flatten" &&
    (action === "status" || action === "resume") &&
    extra.length === 0 &&
    ticks === undefined
  )
    return { request: { command: `flatten-${action}` }, bot };

  if (command === "ladder" && action === "set" && extra.length === 0) {
    const nearTicks = readPositiveInteger("--near-ticks", ticks);
    return { request: { command: "ladder-set", nearTicks }, bot };
  }
  if (command === "ladder" && action === "reset" && extra.length === 0 && ticks === undefined) {
    return { request: { command: "ladder-reset" }, bot };
  }
  if (
    positionals.length <= 1 &&
    ticks === undefined &&
    ["status", "quote", "fair-value", "health"].includes(command)
  ) {
    return { request: { command }, bot };
  }
  throw new Error("invalid bot command or arguments");
}

async function sendRequest(request: Request, bot: string): Promise<Response> {
  return new Promise((resolve, reject) => {
    const socket = connect(socketPath(bot));
    let buffer = "";
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline < 0) return;
      socket.end();
      try {
        resolve(JSON.parse(buffer.slice(0, newline)) as Response);
      } catch (error) {
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
    socket.once("error", (error) =>
      reject(error instanceof Error ? error : new Error(String(error))),
    );
    socket.once("end", () => reject(new Error("control socket closed before replying")));
    socket.write(`${JSON.stringify(request)}\n`);
  });
}

async function main(): Promise<void> {
  let command: ReturnType<typeof readCommand>;
  try {
    command = readCommand();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    console.error(usage);
    process.exitCode = 1;
    return;
  }

  const { request, bot } = command;
  try {
    const response = await sendRequest(request, bot);
    if (!response.ok) {
      console.error(response.error ?? "control request failed");
      process.exitCode = 1;
      return;
    }
    console.log(JSON.stringify(response.data, null, 2));
  } catch (error) {
    console.error(
      `unable to contact ${bot}: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}

await main();
