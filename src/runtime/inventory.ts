import type { EpochOrderState } from "./state.js";
import { RUNTIME_CFG as CFG, RUNTIME_STATE as STATE } from "./context.js";
import type { ApiPositionResponse } from "../utils/types.js";
import { protocolValueToSafeNumber } from "../utils/protocolMath.js";

export function applyPositionSnapshot(
  position: ApiPositionResponse,
  state: EpochOrderState = STATE,
): boolean {
  if (position.assetId !== BigInt(CFG.ASSET_ID) || position.epoch !== state.epoch) {
    return false;
  }

  const closed =
    state.resolvedEpoch === position.epoch ||
    (state.asset?.epoch === position.epoch && state.asset.isResolved);
  const current = state.inventorySeq;

  if (
    !closed &&
    current?.epoch === position.epoch &&
    position.bookSeqId != null &&
    position.bookSeqId < current.seqId
  ) {
    // Inventory already includes newer own-fill information.
    return false;
  }

  const size = protocolValueToSafeNumber(position.size, "position size");
  state.invBase = position.side ? -size : size;
  state.inventorySeq =
    !closed && position.bookSeqId != null
      ? { epoch: position.epoch, seqId: position.bookSeqId }
      : null;
  return true;
}
