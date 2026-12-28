import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

export function defaultFlattenPausePath(
  socketPath: string,
  chainId: number,
  account: string,
  assetId: string,
): string {
  const stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state");
  const botName = basename(socketPath, ".sock");
  return join(
    stateHome,
    "gammaswap",
    "v2-tradingbot",
    `${botName}-${chainId}-${account.toLowerCase()}-${assetId}.paused`,
  );
}

function isFileError(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

export function hasFlattenPause(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (isFileError(error, "ENOENT")) return false;
    throw error;
  }
}

function syncDirectory(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export function saveFlattenPause(path: string): void {
  const directory = dirname(path);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    const fd = openSync(path, "wx", 0o600);
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  } catch (error) {
    if (!isFileError(error, "EEXIST")) throw error;
  }
  syncDirectory(directory);
}

export function clearFlattenPause(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (isFileError(error, "ENOENT")) return;
    throw error;
  }
  try {
    syncDirectory(dirname(path));
  } catch (error) {
    // Keep a visible pause marker if the resume cannot be committed to disk.
    saveFlattenPause(path);
    throw error;
  }
}
