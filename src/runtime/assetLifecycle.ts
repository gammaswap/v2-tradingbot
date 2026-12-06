import type { Wallet } from "ethers";
import type { ApiAssetResponse, AssetEpochCheckResult } from "../utils/types.js";
import { initializePeriodLength, type RuntimeState } from "./state.js";
import { Logger } from "../utils/logger.js";

const logger = new Logger("reconciliation");

export type AssetLifecycleDependencies = {
  getClaimable(epoch: bigint): Promise<bigint>;
  claim(wallet: Wallet, epoch: bigint): Promise<unknown>;
  retainUnresolvedEpoch(): void;
  refreshFairValue(): void;
  markResolved(): void;
};

export async function reconcileAssetEpoch(
  state: RuntimeState,
  currentAsset: ApiAssetResponse,
  wallet: Wallet,
  deps: AssetLifecycleDependencies,
): Promise<AssetEpochCheckResult> {
  // Production startup initializes this cache. When present, verify that
  // later epoch responses still belong to the same market configuration.
  if (state.periodLength !== null) {
    initializePeriodLength(state, currentAsset.assetId);
  }

  if (currentAsset.epoch === state.epoch) {
    const resolved = currentAsset.isResolved || state.resolvedEpoch === currentAsset.epoch;
    state.asset = { ...currentAsset, isResolved: resolved };
    if (resolved) {
      state.resolvedEpoch = currentAsset.epoch;
      deps.markResolved();
    }
    return { changed: false, resolved };
  }

  if (currentAsset.epoch < state.epoch) {
    return { changed: false, resolved: state.asset?.isResolved ?? false };
  }

  const previousEpoch = state.epoch;
  const resolved = state.resolvedEpoch === previousEpoch || state.asset?.isResolved === true;
  // An overlapping epoch can still fill. Defer its claim until resolution is confirmed.
  for (
    let epoch = resolved ? previousEpoch : previousEpoch + 1n;
    epoch < currentAsset.epoch;
    epoch++
  ) {
    try {
      // The exchange calculates whether the account has a winning,
      // unclaimed position, so a separate position lookup is redundant.
      const claimable = await deps.getClaimable(epoch);
      if (claimable > 0n) {
        logger.info(`Claiming ${claimable} at epoch ${epoch}`);
        await deps.claim(wallet, epoch);
      }
    } catch {
      // Claimability and claim failures do not block observing the next
      // epoch. A later reconciliation or restart can retry.
      logger.warn(`Exception while claiming epoch ${epoch}`);
    }
  }

  if (!resolved) deps.retainUnresolvedEpoch();
  state.sharpMovePause = null;
  state.makerQuoteReference = null;
  state.balanceTracking.verified = false;
  state.epoch = currentAsset.epoch;
  state.asset = currentAsset;
  deps.refreshFairValue();
  return { changed: true, resolved: currentAsset.isResolved };
}
