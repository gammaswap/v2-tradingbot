import type { RuntimeState } from "./state.js";

export function isEpochResolved(
  state: Pick<RuntimeState, "resolvedEpoch" | "asset">,
  epoch: bigint,
): boolean {
  return state.resolvedEpoch === epoch || (state.asset?.epoch === epoch && state.asset.isResolved);
}

export function isCurrentEpochExpired(
  state: Pick<RuntimeState, "asset" | "epoch" | "expiredEpoch">,
  atMs = Date.now(),
): boolean {
  const asset = state.asset;
  if (!asset || asset.epoch !== state.epoch) return false;
  return state.expiredEpoch === state.epoch || asset.expiration <= BigInt(Math.floor(atMs / 1_000));
}

export function canTradeCurrentAsset(state: RuntimeState, atMs = Date.now()): boolean {
  return Boolean(
    state.asset &&
    state.asset.epoch === state.epoch &&
    !isEpochResolved(state, state.epoch) &&
    !isCurrentEpochExpired(state, atMs),
  );
}
