import type { RuntimeState } from "./state.js";

export function isCurrentEpochExpired(state: RuntimeState, atMs = Date.now()): boolean {
  const asset = state.asset;
  if (!asset || asset.epoch !== state.epoch) return false;
  return state.expiredEpoch === state.epoch || asset.expiration <= BigInt(Math.floor(atMs / 1_000));
}

export function canTradeCurrentAsset(state: RuntimeState, atMs = Date.now()): boolean {
  return Boolean(
    state.asset &&
    state.asset.epoch === state.epoch &&
    !state.asset.isResolved &&
    state.resolvedEpoch !== state.epoch &&
    !isCurrentEpochExpired(state, atMs),
  );
}
