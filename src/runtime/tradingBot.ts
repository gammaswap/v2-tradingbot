import { applyBalanceSnapshot } from "./accountBalance.js";
import type { ExternalQuoteFilter, ExternalTopOfBook } from "../topOfBook.js";
import { Wallet, ZeroAddress, isAddress } from "ethers";
import {
  DEFAULT_CFG,
  validateOracleNotificationConfiguration,
  validateOrderSizeConfiguration,
  validatePriceConfiguration,
  validateRiskConfiguration,
  type AggressionModel,
} from "../config/config.js";
import { apiGetAsset, apiGetBalance, apiGetPosition } from "../api/api.js";
import {
  cancelAllOpenOrdersOnShutdown,
  cleanUpAllOrders,
  flattenReconciliationBlocker,
  hasPendingOrders,
} from "./loops.js";
import { initializePeriodLength, startFlatten, type FlattenOptions } from "./state.js";
import { applyPositionSnapshot } from "./inventory.js";
import { RuntimeEventQueue } from "./events.js";
import { getExternalQuoteBounds, type ExternalQuoteBounds } from "./externalQuoteBounds.js";
import { SharpMoveProtection } from "./sharpMove.js";
import { startOracleFeed, type OracleFeed } from "./oracle.js";
import { startOrderBookFeed, type OrderBookFeed } from "./orderbook.js";
import { runRuntimeCoordinator } from "./coordinator.js";
import { clamp, isBigIntString, sleep } from "../utils/utils.js";
import { PROTOCOL_LOT_SIZE, PROTOCOL_TICK_SIZE } from "../utils/protocolPrice.js";
import { Logger, type LogLevel } from "../utils/logger.js";
import {
  createBotContext,
  runWithBotContext,
  RUNTIME_CFG as CFG,
  RUNTIME_STATE as STATE,
  type BotContext,
} from "./context.js";
import { startControlServer, type ControlServer } from "./controlServer.js";
import { LADDER_PRICE_MODEL } from "./strategy.js";
import {
  clearFlattenPause,
  defaultFlattenPausePath,
  hasFlattenPause,
  saveFlattenPause,
} from "./flattenPause.js";

const logger = new Logger("tradingBot");

export type ContractAddresses = {
  exchange: string;
  ledger: string;
  settlementToken: string;
  permit2?: string;
  depositLedger?: string;
};

export type TradingBotOptions = {
  /** Wallet controlled by the host application. */
  wallet: Wallet;
  logLevel?: LogLevel;
  isTaker?: boolean;
  apiUrl: string;
  api?: {
    key?: string;
    secret?: string;
    timeoutMs?: number;
  };
  assetId: string;
  controlSocketPath?: string;
  externalQuoteFilter?: ExternalQuoteFilter;
  /** Path to the persistent flatten pause marker. Defaults to the user's state directory. */
  flattenPausePath?: string;
  chainId: number;
  contracts: ContractAddresses;
  orderbookWsUrl?: string;
  bookStaleMs?: number;
  privateRefreshMs?: number;
  hardMinPrice?: number;
  hardMaxPrice?: number;
  dustBalance?: bigint;
  maxOrderSize?: number;
  quote?: {
    repriceTicks?: number;
    resizeUnits?: number;
    sharpMoveTicks?: number;
    resumeQuietMs?: number;
    quoteLoopMs?: number;
    quoteJitterMs?: number;
    orderFailureCooldownMs?: number;
    riskAversionGamma0?: number;
    riskAversionGammaMax?: number;
    riskAversionB?: number;
    totalSizeDecayK?: number;
    totalSizeDecayA?: number;
    totalSizeTimeBucketSeconds?: number;
    levelsPerSide?: number;
    ladderModel?: "equidistant" | "growth-space";
    levelSpacingNear?: number;
    levelSpacingGrowth?: number;
    expiryWidenWindowSeconds?: number;
    expiryWidenMaxHalfSpreadTicks?: number;
    expiryWidenFairValueBandTicks?: number;
    expiryWidenExponent?: number;
    logitHalfSpread?: number;
    quoteSizeConcavity?: number;
  };
  risk?: {
    maxContractExposurePct?: number;
    maxCapitalExposurePct?: number;
    baseReserveMin?: number;
    inventoryTarget?: number;
    inventoryMaxAbs?: number;
  };
  fairValue?: {
    fairValueStaleMs?: number;
    oracleFeedWsUrl?: string;
    enabled?: boolean;
    requireFreshValue?: boolean;
    stalePriceTimeoutMs?: number;
    firstPriceTimeoutMs?: number;
    notifyMinChangeTicks?: number;
    notifyIntervalMs?: number;
    volatility?: number;
    weight?: number;
    paysAboveStrike?: boolean;
  };
  aggression?: {
    model?: AggressionModel;
    aggressionMs?: number;
    aggressionJitterMs?: number;
    fairValueMinEdgeTicks?: number;
    centerPrice?: number;
    upperAnchorPrice?: number;
    wipeLevels?: number;
    slipBuffer?: number;
    maxAggressQty?: number;
    meanReversionK?: number;
    inventorySkewStrength?: number;
    extremePushProbability?: number;
  };
};

export type TradingBotStatus = {
  running: boolean;
  assetId: string;
  epoch: string;
  expiration: string | null;
  isResolved: boolean;
  referencePrice: number | null;
  fairValue: {
    protocolPrice: number;
    probability: number;
    spot: string;
    strike: string;
    expiresInSec: number;
    updatedAtMs: number;
  } | null;
  oracle: {
    price: string | null;
    ts: string | null;
    stale: boolean;
    connected: boolean;
  };
  bookMid: number | null;
  bookUpdatedAtMs: number;
  pendingOrders: number;
  quoteModel: {
    updatedAtMs: number;
    bookMid: number;
    referencePrice: number;
    gamma: number;
    inventorySkew: number;
    calculatedBid: number;
    calculatedAsk: number;
    calculatedMid: number;
    bidSize: number;
    askSize: number;
  } | null;
  externalQuote?: {
    snapshot: ExternalTopOfBook | null;
    bounds: ExternalQuoteBounds;
  };
  accountBalance: number;
  inventory: number;
  oracleConnected: boolean;
  bookConnected: boolean;
};

/**
 * Validates the caller-supplied portion of a bot configuration without
 * reading environment variables or opening a network connection.
 *
 * This is useful for applications that want to validate their configuration
 * during their own startup sequence before constructing a TradingBot.
 */
export function validateTradingBotOptions(options: TradingBotOptions): string[] {
  const errors: string[] = [];

  const filter = options.externalQuoteFilter;
  if (filter !== undefined) {
    if (typeof filter?.feed?.start !== "function") {
      errors.push("externalQuoteFilter.feed must provide a start method");
    }
    if (!Number.isSafeInteger(filter?.bufferTicks) || filter.bufferTicks < 0) {
      errors.push("externalQuoteFilter.bufferTicks must be a non-negative safe integer");
    }
    if (!Number.isSafeInteger(filter?.staleAfterMs) || filter.staleAfterMs < 1) {
      errors.push("externalQuoteFilter.staleAfterMs must be a positive safe integer");
    }
  }

  if (options.flattenPausePath !== undefined && !options.flattenPausePath.trim()) {
    errors.push("flattenPausePath must be a non-empty path");
  }

  if (!options.wallet || !isAddress(options.wallet.address)) {
    errors.push("wallet must have a valid address");
  }

  if (!options.apiUrl?.trim()) {
    errors.push("apiUrl is required");
  } else {
    try {
      const url = new URL(options.apiUrl);
      if (url.protocol !== "https:" && url.protocol !== "http:") {
        errors.push("apiUrl must use http or https");
      }
    } catch {
      errors.push("apiUrl must be a valid URL");
    }
  }

  if (!isBigIntString(options.assetId)) errors.push("assetId must be an integer string");
  if (!Number.isSafeInteger(options.chainId) || options.chainId <= 0) {
    errors.push("chainId must be a positive safe integer");
  }

  for (const name of ["exchange", "ledger", "settlementToken"] as const) {
    const address = options.contracts?.[name];
    if (!isAddress(address) || address.toLowerCase() === ZeroAddress.toLowerCase()) {
      errors.push(`${name} must be a non-zero valid address`);
    }
  }
  for (const name of ["permit2", "depositLedger"] as const) {
    const address = options.contracts?.[name];
    if (
      address !== undefined &&
      (!isAddress(address) || address.toLowerCase() === ZeroAddress.toLowerCase())
    ) {
      errors.push(`${name} must be a non-zero valid address when configured`);
    }
  }

  const apiKeyProvided = Boolean(options.api?.key?.trim());
  const apiSecretProvided = Boolean(options.api?.secret?.trim());
  if (apiKeyProvided !== apiSecretProvided) {
    errors.push("api.key and api.secret must be configured together");
  }

  for (const [name, value] of [
    ["orderbookWsUrl", options.orderbookWsUrl],
    ["fairValue.oracleFeedWsUrl", options.fairValue?.oracleFeedWsUrl],
  ] as const) {
    if (value == null || value.trim() === "") continue;
    try {
      const url = new URL(value);
      if (url.protocol !== "ws:" && url.protocol !== "wss:") {
        errors.push(`${name} must use ws or wss`);
      }
    } catch {
      errors.push(`${name} must be a valid URL`);
    }
  }

  errors.push(
    ...validateOracleNotificationConfiguration({
      ORACLE_NOTIFY_MIN_CHANGE_TICKS:
        options.fairValue?.notifyMinChangeTicks ?? DEFAULT_CFG.ORACLE_NOTIFY_MIN_CHANGE_TICKS,
      ORACLE_NOTIFY_INTERVAL_MS:
        options.fairValue?.notifyIntervalMs ?? DEFAULT_CFG.ORACLE_NOTIFY_INTERVAL_MS,
    }),
  );

  return errors;
}

/*
 * The options above intentionally group timing controls with the subsystem
 * whose behavior they affect. Keep this mapping centralized so constructor
 * overrides continue to use the same validation and defaults as environment
 * configuration.
 */
function getOptionOverrides(options: TradingBotOptions): Record<string, unknown> {
  const overrides: Record<string, unknown> = {
    LOG_LEVEL: options.logLevel,
    IS_TAKER: options.isTaker,
    API_URL: options.apiUrl,
    API_KEY: options.api?.key,
    API_SECRET: options.api?.secret,
    API_TIMEOUT_MS: options.api?.timeoutMs,
    ASSET_ID: options.assetId,
    CHAIN_ID: options.chainId,
    EXCHANGE_ADDRESS: options.contracts.exchange,
    LEDGER_ADDRESS: options.contracts.ledger,
    SETTLEMENT_TOKEN: options.contracts.settlementToken,
    PERMIT2_ADDRESS: options.contracts.permit2,
    DEPOSIT_LEDGER_ADDRESS: options.contracts.depositLedger,
    ORDERBOOK_WS_URL: options.orderbookWsUrl,
    BOOK_STALE_MS: options.bookStaleMs,
    PRIVATE_REFRESH_MS: options.privateRefreshMs,
    HARD_MIN_PRICE: options.hardMinPrice,
    HARD_MAX_PRICE: options.hardMaxPrice,
    DUST_BALANCE: options.dustBalance,
    MAX_ORDER_SIZE: options.maxOrderSize,
    QUOTE_REPRICE_TICKS: options.quote?.repriceTicks,
    QUOTE_RESIZE_UNITS: options.quote?.resizeUnits,
    QUOTE_SHARP_MOVE_TICKS: options.quote?.sharpMoveTicks,
    QUOTE_RESUME_QUIET_MS: options.quote?.resumeQuietMs,
    QUOTE_LOOP_MS: options.quote?.quoteLoopMs,
    QUOTE_JITTER_MS: options.quote?.quoteJitterMs,
    ORDER_FAILURE_COOLDOWN_MS: options.quote?.orderFailureCooldownMs,
    RISK_AVERSION_GAMMA_0: options.quote?.riskAversionGamma0,
    RISK_AVERSION_GAMMA_MAX: options.quote?.riskAversionGammaMax,
    RISK_AVERSION_B: options.quote?.riskAversionB,
    TOTAL_SIZE_DECAY_K: options.quote?.totalSizeDecayK,
    TOTAL_SIZE_DECAY_A: options.quote?.totalSizeDecayA,
    TOTAL_SIZE_TIME_BUCKET_SECONDS: options.quote?.totalSizeTimeBucketSeconds,
    LEVELS_PER_SIDE: options.quote?.levelsPerSide,
    LADDER_PRICE_MODEL:
      options.quote?.ladderModel === "growth-space"
        ? 2
        : options.quote?.ladderModel === "equidistant"
          ? 1
          : undefined,
    LOGIT_HALF_SPREAD: options.quote?.logitHalfSpread,
    QUOTE_SIZE_CONCAVITY: options.quote?.quoteSizeConcavity,
    LEVEL_SPACING_NEAR: options.quote?.levelSpacingNear,
    LEVEL_SPACING_GROWTH: options.quote?.levelSpacingGrowth,
    QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS: options.quote?.expiryWidenWindowSeconds,
    QUOTE_EXPIRY_WIDEN_MAX_HALF_SPREAD_TICKS: options.quote?.expiryWidenMaxHalfSpreadTicks,
    QUOTE_EXPIRY_WIDEN_FAIR_VALUE_BAND_TICKS: options.quote?.expiryWidenFairValueBandTicks,
    QUOTE_EXPIRY_WIDEN_EXPONENT: options.quote?.expiryWidenExponent,
    MAX_CONTRACT_EXPOSURE_PCT: options.risk?.maxContractExposurePct,
    MAX_CAPITAL_EXPOSURE_PERCENT: options.risk?.maxCapitalExposurePct,
    BASE_RESERVE_MIN: options.risk?.baseReserveMin,
    INV_TARGET: options.risk?.inventoryTarget,
    INV_MAX_ABS: options.risk?.inventoryMaxAbs,
    FAIR_VALUE_STALE_MS: options.fairValue?.fairValueStaleMs,
    ORACLE_FEED_WS_URL: options.fairValue?.oracleFeedWsUrl,
    USE_ORACLE_FAIR_VALUE: options.fairValue?.enabled,
    REQUIRE_FRESH_FAIR_VALUE: options.fairValue?.requireFreshValue,
    ORACLE_STALE_PRICE_TIMEOUT_MS: options.fairValue?.stalePriceTimeoutMs,
    ORACLE_FIRST_PRICE_TIMEOUT_MS: options.fairValue?.firstPriceTimeoutMs,
    ORACLE_NOTIFY_MIN_CHANGE_TICKS: options.fairValue?.notifyMinChangeTicks,
    ORACLE_NOTIFY_INTERVAL_MS: options.fairValue?.notifyIntervalMs,
    FAIR_VALUE_VOL: options.fairValue?.volatility,
    FAIR_VALUE_WEIGHT:
      options.fairValue?.weight === undefined ? undefined : clamp(options.fairValue.weight, 0, 1),
    FAIR_VALUE_PAYS_ABOVE_STRIKE: options.fairValue?.paysAboveStrike,
    AGGRESS_MS: options.aggression?.aggressionMs,
    AGGRESS_JITTER_MS: options.aggression?.aggressionJitterMs,
    AGGRESSION_MODEL: options.aggression?.model,
    FAIR_VALUE_MIN_EDGE_TICKS: options.aggression?.fairValueMinEdgeTicks,
    AGGRESSION_CENTER_PRICE: options.aggression?.centerPrice,
    AGGRESSION_UPPER_ANCHOR_PRICE: options.aggression?.upperAnchorPrice,
    WIPE_LEVELS: options.aggression?.wipeLevels,
    SLIP_BUFFER: options.aggression?.slipBuffer,
    MAX_AGGRESS_QTY: options.aggression?.maxAggressQty,
    MEANREV_K: options.aggression?.meanReversionK,
    INV_SKEW_STRENGTH: options.aggression?.inventorySkewStrength,
    EXTREME_PUSH_PROB: options.aggression?.extremePushProbability,
  };

  return Object.fromEntries(Object.entries(overrides).filter(([, value]) => value !== undefined));
}

export class TradingBot {
  private readonly wallet: Wallet;
  private readonly sharpMove: SharpMoveProtection;
  private readonly context: BotContext;
  private readonly controlSocketPath?: string;
  private readonly flattenPausePath?: string;
  private readonly abortController = new AbortController();
  private coordinatorPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private oracleFeed: OracleFeed | null = null;
  private orderBookFeed: OrderBookFeed | null = null;
  private running = false;
  private controlServer: ControlServer | null = null;

  /**
   * Creates a bot instance with isolated configuration, state, intents, and
   * cooldowns. Websocket feeds remain owned by this instance.
   */
  constructor(options: TradingBotOptions) {
    const optionErrors = validateTradingBotOptions(options);
    if (optionErrors.length > 0) {
      throw new Error(`invalid trading bot options: ${optionErrors.join("; ")}`);
    }

    this.wallet = options.wallet;
    this.sharpMove = new SharpMoveProtection(this.wallet);
    this.controlSocketPath = options.controlSocketPath;
    this.flattenPausePath =
      options.flattenPausePath ??
      (options.controlSocketPath
        ? defaultFlattenPausePath(
            options.controlSocketPath,
            options.chainId,
            this.wallet.address,
            BigInt(options.assetId).toString(),
          )
        : undefined);
    this.context = createBotContext(getOptionOverrides(options));
    this.context.externalQuoteFilter = options.externalQuoteFilter;
    this.context.state.account = this.wallet.address;

    const errors = [
      ...validatePriceConfiguration(this.context.config),
      ...validateOrderSizeConfiguration(this.context.config),
      ...validateRiskConfiguration(this.context.config),
    ];
    if (errors.length > 0) {
      throw new Error(`invalid trading bot configuration: ${errors.join("; ")}`);
    }
  }

  async start(): Promise<void> {
    return runWithBotContext(this.context, () => this.startInContext());
  }

  private async startInContext(): Promise<void> {
    if (this.running) throw new Error("trading bot is already running");

    const asset = await apiGetAsset();
    if (!asset.registered) throw new Error(`asset ${CFG.ASSET_ID} is not registered`);

    STATE.asset = asset;
    STATE.epoch = asset.epoch;
    initializePeriodLength(STATE, asset.assetId);
    if (this.flattenPausePath && hasFlattenPause(this.flattenPausePath)) {
      STATE.flatten = {
        phase: "paused",
        epoch: STATE.epoch,
        nextAttemptAt: Infinity,
        reason: "Restored after restart. Use flatten start to close or flatten resume to trade.",
      };
      logger.info("restored flatten pause", { epoch: STATE.epoch.toString() });
    }

    await cleanUpAllOrders(this.wallet);
    await sleep(3_000);

    if (await hasPendingOrders()) {
      throw new Error(`resting orders remain after cleanup at epoch ${STATE.epoch}`);
    }
    await sleep(1000 * 2);
    const balance = await apiGetBalance();
    const position = await apiGetPosition(STATE.epoch);
    if (!applyPositionSnapshot(position)) {
      throw new Error("Unable to initialize inventory from the position snapshot");
    }
    applyBalanceSnapshot(STATE, balance);

    const queue = new RuntimeEventQueue();
    // This call is unconditional so the bot always owns an OracleFeed
    // with close() and waitForFirstPrice(). startOracleFeed() returns a
    // no-op feed when USE_ORACLE_FAIR_VALUE is false, so no oracle
    // websocket is started in that mode.
    this.oracleFeed = await startOracleFeed(queue, (price) => {
      if (this.running) this.sharpMove.onFairValue(price);
    });
    this.orderBookFeed = await startOrderBookFeed(queue);

    if (CFG.USE_ORACLE_FAIR_VALUE) {
      const gotFirstPrice = await this.oracleFeed.waitForFirstPrice(
        CFG.ORACLE_FIRST_PRICE_TIMEOUT_MS,
      );
      if (!gotFirstPrice && CFG.REQUIRE_FRESH_FAIR_VALUE) {
        await this.stopFeeds();
        throw new Error("no fresh oracle price was received before timeout");
      }
    }

    if (this.controlSocketPath) {
      this.controlServer = await startControlServer({
        socketPath: this.controlSocketPath,
        getStatus: () => this.getStatus(),
        setLadderNearTicks: (nearTicks) => this.setLadderNearTicks(nearTicks, queue),
        flatten: {
          start: (options) => this.startFlatten(options, queue),
          status: () => this.getFlattenStatus(),
          resume: () => this.resumeFlatten(queue),
        },
      });
    }
    this.running = true;
    this.coordinatorPromise = runRuntimeCoordinator(
      this.wallet,
      queue,
      this.abortController.signal,
      this.context,
      () => this.sharpMove.requestSweep(),
    ).finally(async () => {
      this.running = false;
      await this.sharpMove.stop();
      this.context.state.sharpMovePause = null;
      this.context.state.makerQuoteReference = null;
    });
    logger.info("trading bot started", { assetId: CFG.ASSET_ID, epoch: STATE.epoch.toString() });
  }

  async stop(): Promise<void> {
    if (!this.running && !this.coordinatorPromise) return;
    if (!this.shutdownPromise) {
      this.shutdownPromise = runWithBotContext(this.context, () => this.stopInContext());
    }
    return this.shutdownPromise;
  }

  private async stopInContext(): Promise<void> {
    logger.info("stopping trading bot");
    this.abortController.abort();
    await this.sharpMove.stop();

    // Wait for an in-flight coordinator pass so it cannot submit new work
    // concurrently with the shutdown cancel-all request.
    try {
      await this.coordinatorPromise;
    } catch (error) {
      logger.warn("coordinator stopped with an error:", error);
    }

    await this.stopFeeds();

    // Cancel-all is best effort and bounded. A failure is logged, but it
    // must not prevent websocket cleanup or the process from exiting.
    try {
      await cancelAllOpenOrdersOnShutdown(this.wallet, STATE.epoch);
    } catch (error) {
      logger.error("failed to cancel open orders during shutdown:", error);
    }

    this.coordinatorPromise = null;
    this.running = false;
    await this.controlServer?.close();
    this.controlServer = null;
    logger.info("trading bot stopped");
  }

  getStatus(): TradingBotStatus {
    const { config, state, externalQuoteFilter } = this.context;
    const snapshot = state.externalTopOfBook;
    const bounds = config.IS_TAKER
      ? undefined
      : getExternalQuoteBounds(externalQuoteFilter, snapshot, Date.now());
    return {
      running: this.running,
      assetId: config.ASSET_ID,
      epoch: state.epoch.toString(),
      expiration: state.asset?.expiration?.toString() ?? null,
      isResolved: state.asset?.isResolved ?? false,
      referencePrice: state.fairValue?.protocolPrice ?? state.lastMid ?? null,
      fairValue: state.fairValue
        ? {
            ...state.fairValue,
            spot: state.fairValue.spot.toString(),
            strike: state.fairValue.strike.toString(),
          }
        : null,
      oracle: {
        price: state.oracle.price?.toString() ?? null,
        ts: state.oracle.ts?.toString() ?? null,
        stale: state.oracle.stale,
        connected: state.oracle.connected,
      },
      bookMid: state.lastMid ?? null,
      bookUpdatedAtMs: state.bookUpdatedAtMs,
      pendingOrders: state.pending.size,
      quoteModel: state.quoteModel,
      ...(bounds && { externalQuote: { snapshot: snapshot ? { ...snapshot } : null, bounds } }),
      accountBalance: state.accountBalance,
      inventory: state.invBase,
      oracleConnected: state.oracle.connected,
      bookConnected: state.bookUpdatedAtMs > 0,
    };
  }

  private setLadderNearTicks(nearTicks: number | null, queue: RuntimeEventQueue): void {
    const { config, state } = this.context;
    if (!this.running || this.abortController.signal.aborted) {
      throw new Error("the bot is not running");
    }
    if (config.IS_TAKER || config.LADDER_PRICE_MODEL !== LADDER_PRICE_MODEL.GROWTH_SPACE) {
      throw new Error("ladder override requires a maker bot using LADDER_PRICE_MODEL=2");
    }
    if (state.ladderNearTicksOverride === nearTicks) return;

    state.ladderNearTicksOverride = nearTicks;
    state.ladderSpacingRevision += 1;
    queue.publish({ type: "quote-settings-changed" });
  }

  private startFlatten(options: FlattenOptions, queue: RuntimeEventQueue): void {
    if (!this.running || this.abortController.signal.aborted)
      throw new Error("the bot is not running");
    const { config, state } = this.context;
    if (options.limitPrice < config.HARD_MIN_PRICE || options.limitPrice > config.HARD_MAX_PRICE) {
      throw new Error("flatten price limit is outside the bot's configured price bounds");
    }
    const path = this.flattenPausePath;
    startFlatten(state, queue, options, path ? () => saveFlattenPause(path) : undefined);
  }

  private getFlattenStatus(): Record<string, unknown> {
    const { state } = this.context;
    const flatten = state.flatten;
    const limits = flatten?.phase === "paused" ? null : flatten;
    const epoch = flatten?.epoch ?? state.epoch;
    const position = epoch === state.epoch ? state : state.settlingEpochs.get(epoch)?.state;
    return {
      phase: flatten?.phase ?? "inactive",
      epoch: epoch.toString(),
      remainingInventory: position?.inventorySeq?.epoch === epoch ? position.invBase : null,
      side: limits?.side ?? null,
      limitTicks: limits ? limits.limitPrice / PROTOCOL_TICK_SIZE : null,
      maxLots: limits ? limits.maxSize / PROTOCOL_LOT_SIZE : null,
      reason: flatten?.reason ?? null,
    };
  }

  private resumeFlatten(queue: RuntimeEventQueue): void {
    if (!this.running || this.abortController.signal.aborted)
      throw new Error("the bot is not running");
    const { state, orderIntents } = this.context;
    if (!state.flatten) return;
    if (state.flatten.phase === "draining" || orderIntents.getOutstanding().length > 0) {
      throw new Error("cannot resume while flatten orders and position are reconciling");
    }
    const previous = state.settlingEpochs.get(state.flatten.epoch)?.state;
    if (
      previous &&
      (previous.pending.size > 0 ||
        Array.from(previous.ownOrders.orders.values()).some(
          (order) =>
            order.submissionPending || order.status === "submitted" || order.status === "open",
        ))
    ) {
      throw new Error("cannot resume while orders from the flatten epoch are unsettled");
    }
    const blocker = runWithBotContext(this.context, () =>
      flattenReconciliationBlocker(state.epoch),
    );
    if (blocker) throw new Error(`cannot resume: ${blocker}`);

    if (this.flattenPausePath) clearFlattenPause(this.flattenPausePath);
    state.flatten = null;
    queue.publish({ type: "flatten-changed" });
  }

  private async stopFeeds(): Promise<void> {
    const feeds = [this.oracleFeed?.close(), this.orderBookFeed?.close()].filter(
      (promise): promise is Promise<void> => promise !== undefined,
    );
    await Promise.allSettled(feeds);
    this.oracleFeed = null;
    this.orderBookFeed = null;
  }
}
