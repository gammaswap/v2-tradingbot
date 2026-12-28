import { connect } from "node:net";
import { parseArgs } from "node:util";

type Request = { command: string; nearTicks?: number };

type Response = {
  ok: boolean;
  data?: Record<string, unknown>;
  error?: string;
};

const usage = `Usage:
  pnpm bot <status|quote|fair-value|health> --bot <name>
  pnpm bot ladder set --near-ticks <integer> --bot <name>
  pnpm bot ladder reset --bot <name>`;

function socketPath(botName: string): string {
  const normalized = botName.endsWith("-bot") ? botName : `${botName}-bot`;
  return process.env.CONTROL_SOCKET_DIR
    ? `${process.env.CONTROL_SOCKET_DIR}/gammaswap-${normalized}.sock`
    : `/tmp/gammaswap-${normalized}.sock`;
}

function readCommand(): { request: Request; bot: string } {
  const { positionals, values } = parseArgs({
    options: { bot: { type: "string" }, "near-ticks": { type: "string" } },
    allowPositionals: true,
  });
  const { bot, "near-ticks": ticks } = values;
  const [command = "status", action, ...extra] = positionals;
  if (!bot) throw new Error("--bot is required");

  if (command === "ladder" && action === "set" && extra.length === 0) {
    const nearTicks = Number(ticks);
    if (!Number.isSafeInteger(nearTicks) || nearTicks < 1) {
      throw new Error("--near-ticks must be a positive whole number");
    }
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
