import { isAddress, type Wallet, ZeroAddress, ZeroHash } from "ethers";
import {
  buildCancel,
  buildCancelReplace,
  buildOrder,
  createExchangeClient,
  createInfoClient,
  getDefaultExchangeContracts,
  getExchangeDomain,
  hashFillOrderJS,
  hashCancelOrderJS,
  hashCancelReplaceOrderJS,
  OrderSide,
  parsePriceInput,
  parseSizeInput,
  SignatureType,
  TimeInForce,
  type ExchangeClient,
  type ExchangeContractsInput,
  type FetchLike,
  type HttpResult,
  type PlaceOrderInput,
  type OrderStatusResponse,
} from "@gammaswap/v2-exchange-sdk";
import { RUNTIME_CFG as CFG, RUNTIME_STATE as STATE, type Side } from "../runtime/context.js";
import type {
  ApiBalancesResponse,
  ApiAssetResponse,
  ApiBookResponse,
  ApiClaimableResponse,
  ApiPendingResponse,
  ApiPositionResponse,
  ApiResolutionPriceResponse,
  BookLevel,
  PendingOrder,
} from "../utils/types.js";
import { assertProtocolOrder, assertProtocolPrice } from "../utils/protocolPrice.js";
import { Logger } from "../utils/logger.js";
import { measureAsync } from "../utils/timing.js";

const logger = new Logger("api");

function submissionTimingSummary(response: { data: unknown }): Record<string, unknown> {
  const data = response.data;
  return {
    exchangeStatus:
      data != null && typeof data === "object" && "status" in data ? data.status : undefined,
  };
}

const PRICE_TENTH_CENT_SCALE = 1_000n;
const SIZE_HUNDREDTH_SCALE = 10_000n;

const sdkFetch: FetchLike = async (url, init = {}) => {
  const headers = new Headers(init.headers);
  if (CFG.API_KEY) headers.set("X-API-KEY", CFG.API_KEY);

  if (CFG.API_SECRET && init.body != null) {
    const body = typeof init.body === "string" ? init.body : await new Response(init.body).text();
    const { createHmac } = await import("node:crypto");
    headers.set("X-SIGNATURE", createHmac("sha256", CFG.API_SECRET).update(body).digest("hex"));
  }

  return measureAsync(
    logger,
    "http",
    {
      assetId: CFG.ASSET_ID,
      method: init.method ?? "GET",
      path: new URL(String(url)).pathname,
    },
    () => fetch(url, { ...init, headers }),
    (response) => ({
      httpStatus: response.status,
      httpOk: response.ok,
    }),
  );
};

export function getInfoClientOptions() {
  return {
    apiUrl: CFG.API_URL,
    fetch: sdkFetch,
    timeoutMs: CFG.API_TIMEOUT_MS,
  };
}

const infoClients = new Map<string, ReturnType<typeof createInfoClient>>();

function getInfoClient() {
  const key = `${CFG.API_URL}:${CFG.API_TIMEOUT_MS}:${CFG.API_KEY}:${CFG.API_SECRET}`;
  const cached = infoClients.get(key);
  if (cached) return cached;
  const client = createInfoClient(getInfoClientOptions());
  infoClients.set(key, client);
  return client;
}

const exchangeClients = new Map<string, ExchangeClient>();

function getExchangeClient(wallet: Wallet): ExchangeClient {
  const key = [
    wallet.address.toLowerCase(),
    CFG.API_URL,
    CFG.CHAIN_ID,
    CFG.EXCHANGE_ADDRESS,
    CFG.LEDGER_ADDRESS,
    CFG.SETTLEMENT_TOKEN,
    CFG.PERMIT2_ADDRESS,
  ].join(":");
  const cached = exchangeClients.get(key);
  if (cached) return cached;

  const client = createExchangeClient({
    apiUrl: CFG.API_URL,
    wallet,
    chainId: CFG.CHAIN_ID.toString(),
    fetch: sdkFetch,
    contracts: getConfiguredContracts(),
    infoClient: getInfoClient(),
  });

  exchangeClients.set(key, client);
  return client;
}

export function getConfiguredContracts(): ExchangeContractsInput | undefined {
  if (!isNonZeroAddress(CFG.EXCHANGE_ADDRESS) || !isNonZeroAddress(CFG.LEDGER_ADDRESS)) {
    return undefined;
  }

  const contracts: ExchangeContractsInput = {
    exchange: CFG.EXCHANGE_ADDRESS,
    ledger: CFG.LEDGER_ADDRESS,
  };

  if (isNonZeroAddress(CFG.DEPOSIT_LEDGER_ADDRESS))
    contracts.depositLedger = CFG.DEPOSIT_LEDGER_ADDRESS;
  if (isNonZeroAddress(CFG.SETTLEMENT_TOKEN)) contracts.settlementToken = CFG.SETTLEMENT_TOKEN;
  if (isNonZeroAddress(CFG.PERMIT2_ADDRESS)) contracts.permit2 = CFG.PERMIT2_ADDRESS;

  return contracts;
}

function isNonZeroAddress(value: string): boolean {
  return isAddress(value) && value.toLowerCase() !== ZeroAddress.toLowerCase();
}

export function protocolPriceToSdkInput(price: number | bigint): string {
  assertProtocolPrice(price);
  const value = toProtocolBigInt(price, "price");
  if (value % PRICE_TENTH_CENT_SCALE !== 0n) {
    throw new Error(`price ${value.toString()} cannot be represented as SDK price input`);
  }

  const tenthsOfCents = value / PRICE_TENTH_CENT_SCALE;
  return `${tenthsOfCents / 10n}.${tenthsOfCents % 10n}`;
}

export function protocolAmountToSdkInput(amount: number | bigint): string {
  const value = toProtocolBigInt(amount, "amount");
  if (value % SIZE_HUNDREDTH_SCALE !== 0n) {
    throw new Error(`amount ${value.toString()} cannot be represented as SDK amount input`);
  }

  const hundredths = value / SIZE_HUNDREDTH_SCALE;
  const whole = hundredths / 100n;
  const fraction = hundredths % 100n;
  if (fraction === 0n) return whole.toString();
  if (fraction % 10n === 0n) return `${whole.toString()}.${(fraction / 10n).toString()}`;
  return `${whole.toString()}.${fraction.toString().padStart(2, "0")}`;
}

function toProtocolBigInt(value: number | bigint, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative safe integer in protocol units`);
  }
  return BigInt(value);
}

function parseBigIntField(value: unknown, label: string): bigint {
  if (typeof value === "bigint") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return BigInt(value);
  if (typeof value === "string" && /^(0|[1-9]\d*)$/.test(value)) return BigInt(value);
  throw new Error(`Invalid bigint field ${label}: ${String(value)}`);
}

function parseNumberField(value: unknown, label: string): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  throw new Error(`Invalid number field ${label}: ${String(value)}`);
}

function normalizeBookLevel(input: any, side: Side, epoch: number): BookLevel {
  const price = parseNumberField(input.price, "level.price");
  return {
    price,
    size: parseNumberField(input.size, "level.size"),
    orderCount: Number(input.orderCount ?? input.orders?.length ?? 0),
    orders: normalizePendingOrders(input.orders ?? [], side, epoch, price),
  };
}

function normalizePendingOrders(
  orders: any[],
  side: Side,
  epoch: number,
  fallbackPrice?: number,
): PendingOrder[] {
  return orders.map((order) => ({
    id: String(order.id),
    price: parseNumberField(order.price ?? fallbackPrice, "order.price"),
    size: parseNumberField(order.size, "order.size"),
    side: side,
    time: parseNumberField(order.time, "order.time"),
    account: String(order.account ?? ""),
    epoch: BigInt(epoch),
  }));
}

function normalizeBook(data: any): ApiBookResponse {
  const epoch = parseNumberField(data.epoch, "book.epoch");
  return {
    assetId: parseBigIntField(data.assetId ?? CFG.ASSET_ID, "book.assetId"),
    epoch: parseBigIntField(data.epoch, "book.epoch"),
    seqId: parseBigIntField(data.seqId, "book.seqId"),
    ts: parseBigIntField(data.ts ?? Date.now(), "book.ts"),
    bids: (data.bids || []).map((level: BookLevel) => normalizeBookLevel(level, "buy", epoch)),
    asks: (data.asks || []).map((level: BookLevel) => normalizeBookLevel(level, "sell", epoch)),
  };
}

function normalizePending(data: any, address: string, epoch: number): ApiPendingResponse {
  return {
    assetId: parseBigIntField(data.assetId ?? CFG.ASSET_ID, "pending.assetId"),
    seqId: parseBigIntField(data.seqId, "pending.seqId"),
    ts: parseBigIntField(data.ts ?? Date.now(), "pending.ts"),
    epoch: parseBigIntField(data.epoch ?? epoch, "pending.epoch"),
    buys: normalizePendingOrders(data.buys ?? [], "buy", epoch).map((order) => ({
      ...order,
      account: order.account || address,
    })),
    sells: normalizePendingOrders(data.sells ?? [], "sell", epoch).map((order) => ({
      ...order,
      account: order.account || address,
    })),
  };
}

function normalizeBalance(data: any): ApiBalancesResponse {
  return {
    account: String(data.account ?? STATE.account),
    ts: parseNumberField(data.ts ?? Date.now(), "balance.ts"),
    txId: data.txId == null ? undefined : parseBigIntField(data.txId, "balance.txId"),
    balance: parseBigIntField(data.balance, "balance.balance"),
    pending: parseBigIntField(data.pending, "balance.pending"),
  };
}

function normalizePosition(data: any, epoch: number): ApiPositionResponse {
  return {
    account: String(data.account ?? STATE.account),
    assetId: parseBigIntField(data.assetId ?? CFG.ASSET_ID, "position.assetId"),
    epoch: parseBigIntField(data.epoch ?? epoch, "position.epoch"),
    ts: parseNumberField(data.ts ?? Date.now(), "position.ts"),
    txId: data.txId == null ? undefined : parseBigIntField(data.txId, "position.txId"),
    bookSeqId:
      data.bookSeqId == null ? undefined : parseBigIntField(data.bookSeqId, "position.bookSeqId"),
    size: parseBigIntField(data.size, "position.size"),
    margin: parseBigIntField(data.margin, "position.margin"),
    balance: parseBigIntField(data.balance, "position.balance"),
    pnl: parseBigIntField(data.pnl, "position.pnl"),
    side: Boolean(data.side),
    bSide: Boolean(data.bSide),
    mSide: Boolean(data.mSide),
    pSide: Boolean(data.pSide),
  };
}

function normalizeResolutionPrice(data: any): ApiResolutionPriceResponse {
  return {
    assetId: parseBigIntField(data.assetId ?? CFG.ASSET_ID, "resolution.assetId"),
    epoch: parseBigIntField(data.epoch, "resolution.epoch"),
    price: parseBigIntField(data.price, "resolution.price"),
    id: parseNumberField(data.id, "resolution.id"),
    ts: parseBigIntField(data.ts, "resolution.ts"),
    isNull: Boolean(data.isNull),
  };
}

export function normalizeAsset(data: any): ApiAssetResponse {
  return {
    assetId: parseBigIntField(data.assetId, "asset.assetId"),
    epoch: parseBigIntField(data.epoch, "asset.epoch"),
    ...(data.totalVolume == null
      ? {}
      : { totalVolume: parseBigIntField(data.totalVolume, "asset.totalVolume") }),
    ...(data.totalMargin == null
      ? {}
      : { totalMargin: parseBigIntField(data.totalMargin, "asset.totalMargin") }),
    registered: Boolean(data.registered),
    expiration: parseBigIntField(data.expiration, "asset.expiration"),
    assetType: parseBigIntField(data.assetType, "asset.assetType"),
    strikePrice: parseBigIntField(data.strikePrice, "asset.strikePrice"),
    resolutionPrice: parseBigIntField(data.resolutionPrice, "asset.resolutionPrice"),
    isResolved: Boolean(data.isResolved),
    ledger: String(data.ledger),
  };
}

function unwrapData<T>(result: HttpResult<T>): T {
  return result.data;
}

export async function apiGetBook(epoch: bigint | number): Promise<ApiBookResponse> {
  const data = unwrapData(
    await getInfoClient().getOrderBook({ assetId: CFG.ASSET_ID, epoch: epoch.toString() }),
  );
  return normalizeBook(data);
}

export async function apiGetAsset(): Promise<ApiAssetResponse> {
  const data = unwrapData(await getInfoClient().getAsset(CFG.ASSET_ID));
  return normalizeAsset(data);
}

export async function apiGetAssetAtEpoch(epoch: bigint | number): Promise<ApiAssetResponse> {
  const data = unwrapData(
    await getInfoClient().getAssetAtEpoch({
      assetId: CFG.ASSET_ID,
      epoch: epoch.toString(),
    }),
  );
  return normalizeAsset(data);
}

export async function apiGetBalance(): Promise<ApiBalancesResponse> {
  const data = unwrapData(await getInfoClient().getBalance(STATE.account));
  return normalizeBalance(data);
}

export async function apiGetOrderStatus(hash: string): Promise<OrderStatusResponse> {
  const { data } = await getInfoClient().getOrderStatus(hash);
  if (data.hash !== hash.toLowerCase()) {
    throw new Error("Order status response has an unexpected hash");
  }
  return data;
}

export async function apiGetPosition(epoch: bigint | number): Promise<ApiPositionResponse> {
  const data = unwrapData(
    await getInfoClient().getPosition({
      account: STATE.account,
      assetId: CFG.ASSET_ID,
      epoch: epoch.toString(),
    }),
  );
  return normalizePosition(data, Number(epoch));
}

export async function apiGetClaimable(epoch: bigint | number): Promise<ApiClaimableResponse> {
  const data = unwrapData(
    await getInfoClient().getClaimable({
      account: STATE.account,
      assetId: CFG.ASSET_ID,
      epoch: epoch.toString(),
    }),
  );

  return {
    account: String(data.account ?? STATE.account),
    assetId: parseBigIntField(data.assetId ?? CFG.ASSET_ID, "claimable.assetId"),
    epoch: parseBigIntField(data.epoch ?? epoch, "claimable.epoch"),
    claimable: parseBigIntField(data.claimable, "claimable.claimable"),
  };
}

export async function apiGetPending(
  address: string,
  epoch: bigint | number,
): Promise<ApiPendingResponse> {
  const data = unwrapData(
    await getInfoClient().getBookOrders({
      assetId: CFG.ASSET_ID,
      epoch: epoch.toString(),
      account: address,
    }),
  );
  return normalizePending(data, address, Number(epoch));
}

export async function apiLastResolutionPrice(): Promise<ApiResolutionPriceResponse> {
  const data = unwrapData(await getInfoClient().getLastResolutionPrice(CFG.ASSET_ID));
  return normalizeResolutionPrice(data);
}

function signingDomain() {
  const contracts =
    getConfiguredContracts() ?? getDefaultExchangeContracts(CFG.CHAIN_ID.toString());
  if (!contracts) throw new Error(`No exchange contracts configured for chain ${CFG.CHAIN_ID}`);
  return getExchangeDomain(CFG.CHAIN_ID, contracts.exchange);
}

function calculateOrderHash(wallet: Wallet, input: PlaceOrderInput): string {
  if (input.nonce == null) {
    throw new Error("An explicit nonce is required for the onPrepared callback");
  }
  const order = buildOrder({
    assetId: input.assetId,
    epoch: input.epoch,
    side: input.side,
    price: parsePriceInput(input.price),
    size: parseSizeInput(input.size),
    timeInForce: input.timeInForce ?? TimeInForce.GTC,
    nonce: input.nonce,
    signer: wallet.address,
    signatureType: SignatureType.EOA,
    sender: wallet.address,
    approvalNonce: 0n,
  });
  return hashFillOrderJS(order, signingDomain());
}

/** Calls onPrepared synchronously before submission; the callback requires an explicit nonce. */
export async function apiSendOrder(
  wallet: Wallet,
  order: {
    epoch: bigint | number;
    side: Side;
    price: number;
    size: number;
    tif?: 0n | 1n | 2n | 3n;
    nonce?: bigint;
  },
  onPrepared?: (orderHash: string) => void,
) {
  assertProtocolOrder(order.side, order.size, order.price);
  const client = getExchangeClient(wallet);
  const input = {
    assetId: CFG.ASSET_ID,
    epoch: order.epoch.toString(),
    side: order.side === "buy" ? OrderSide.BUY : OrderSide.SELL,
    price: protocolPriceToSdkInput(order.price),
    size: protocolAmountToSdkInput(order.size),
    timeInForce: order.tif ?? TimeInForce.GTC,
    ...(order.nonce == null ? {} : { nonce: order.nonce }),
  };
  if (onPrepared) onPrepared(calculateOrderHash(wallet, input));
  const res = await measureAsync(
    logger,
    "place-order",
    {
      assetId: CFG.ASSET_ID,
      epoch: order.epoch.toString(),
      nonce: order.nonce?.toString(),
      side: order.side,
      price: order.price,
      size: order.size,
    },
    () => client.placeOrder(input),
    submissionTimingSummary,
  );

  logger.debug("signedOrderMessage:", res.request);
  return res;
}

export async function apiCancelOrder(
  wallet: Wallet,
  epoch: bigint | number,
  orderHash: string,
  nonce?: bigint,
  onPrepared?: (requestHash: string) => void,
) {
  const client = getExchangeClient(wallet);
  const input = {
    assetId: CFG.ASSET_ID,
    epoch: epoch.toString(),
  };

  const nonceInput = nonce == null ? {} : { nonce };
  if (onPrepared) {
    if (nonce == null) {
      throw new Error("An explicit nonce is required for the onPrepared callback");
    }
    const command = buildCancel({
      ...input,
      orderHash,
      nonce,
      signer: wallet.address,
      signatureType: SignatureType.EOA,
      sender: wallet.address,
      approvalNonce: 0n,
    });
    onPrepared(hashCancelOrderJS(command, signingDomain()));
  }
  const cancelAll = orderHash.toLowerCase() === ZeroHash.toLowerCase();
  const res = await measureAsync(
    logger,
    cancelAll ? "cancel-all" : "cancel-order",
    {
      assetId: CFG.ASSET_ID,
      epoch: epoch.toString(),
      orderHash,
      nonce: nonce?.toString(),
    },
    () =>
      cancelAll
        ? client.cancelAll({ ...input, ...nonceInput })
        : client.cancelOrder({ ...input, orderHash, ...nonceInput }),
    submissionTimingSummary,
  );

  logger.debug("signedCancelMessage:", res.request);
  return res;
}

export async function apiClaim(wallet: Wallet, epoch: bigint | number) {
  const client = getExchangeClient(wallet);
  const res = await client.claim({
    assetId: CFG.ASSET_ID,
    epoch: epoch.toString(),
  });

  logger.debug("signedClaimMessage:", res.request);
  return res;
}

/** Supplies the replacement order hash and command hash before submission. */
export async function apiCancelReplaceOrder(
  wallet: Wallet,
  input: {
    epoch: bigint | number;
    orderHash: string;
    side: Side;
    price: number;
    size: number;
    allOrNothing?: boolean;
    timeInForce?: 0n | 1n | 2n | 3n;
    nonce: bigint;
    replacementNonce: bigint;
  },
  onPrepared?: (replacementHash: string, requestHash: string) => void,
) {
  assertProtocolOrder(input.side, input.size, input.price);
  const client = getExchangeClient(wallet);
  const orderInput = {
    assetId: CFG.ASSET_ID,
    epoch: input.epoch.toString(),
    cancelOrderHash: input.orderHash,
    side: input.side === "buy" ? OrderSide.BUY : OrderSide.SELL,
    price: protocolPriceToSdkInput(input.price),
    size: protocolAmountToSdkInput(input.size),
    timeInForce: input.timeInForce ?? TimeInForce.ALO,
    allOrNothing: input.allOrNothing ?? false,
    nonce: input.nonce,
    replacementNonce: input.replacementNonce,
  };
  if (onPrepared) {
    const replacementHash = calculateOrderHash(wallet, {
      ...orderInput,
      nonce: input.replacementNonce,
    });
    const command = buildCancelReplace({
      assetId: orderInput.assetId,
      epoch: orderInput.epoch,
      cancelOrderHash: input.orderHash,
      replacementOrderHash: replacementHash,
      allOrNothing: orderInput.allOrNothing,
      nonce: input.nonce,
      signer: wallet.address,
      signatureType: SignatureType.EOA,
      sender: wallet.address,
      approvalNonce: 0n,
    });
    onPrepared(replacementHash, hashCancelReplaceOrderJS(command, signingDomain()));
  }
  const res = await measureAsync(
    logger,
    "cancel-replace-order",
    {
      assetId: CFG.ASSET_ID,
      epoch: input.epoch.toString(),
      orderHash: input.orderHash,
      nonce: input.nonce.toString(),
      side: input.side,
      price: input.price,
      size: input.size,
    },
    () => client.cancelReplaceOrder(orderInput),
    submissionTimingSummary,
  );

  logger.debug("signedCancelReplaceMessage:", res.request);
  return res;
}
