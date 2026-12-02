import { RUNTIME_CFG as CFG, RUNTIME_STATE as STATE } from "./context.js";
import type { ApiPositionResponse } from "../utils/types.js";
import { protocolValueToSafeNumber } from "../utils/protocolMath.js";

export function applyPositionSnapshot(position: ApiPositionResponse): boolean {
  if (position.assetId !== BigInt(CFG.ASSET_ID) || position.epoch !== STATE.epoch) {
    return false;
  }

  const closed =
    STATE.resolvedEpoch === position.epoch ||
    (STATE.asset?.epoch === position.epoch && STATE.asset.isResolved);
  const current = STATE.inventorySeq;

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
  STATE.invBase = position.side ? -size : size;
  STATE.inventorySeq =
    !closed && position.bookSeqId != null
      ? { epoch: position.epoch, seqId: position.bookSeqId }
      : null;
  return true;
}
