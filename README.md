# @gammaswap/v2-tradingbot

An ESM Node.js library for running GammaSwap V2 maker or taker trading bots.
It manages market-data feeds, order lifecycle reconciliation, risk checks, and
graceful shutdown; your application supplies the wallet and strategy settings.

## Install and create a bot

Node.js 20 or newer is required. This package is ESM-only.

```bash
npm install @gammaswap/v2-tradingbot ethers
```

Pass a wallet and all trading-critical settings explicitly. Do not place a
mnemonic or private key in source control.

```ts
import { Wallet } from "ethers";
import {
  TradingBot,
  validateTradingBotOptions,
  type TradingBotOptions,
} from "@gammaswap/v2-tradingbot";

if (!process.env.PRIVATE_KEY) throw new Error("PRIVATE_KEY is required");

const options: TradingBotOptions = {
  wallet: new Wallet(process.env.PRIVATE_KEY),
  isTaker: false, // maker mode: passive ALO quote maintenance
  apiUrl: "https://external-api.gammaswap.com/api",
  // Omit `api` only when the target exchange endpoint does not require it.
  api: {
    key: process.env.GAMMASWAP_API_KEY ?? "",
    secret: process.env.GAMMASWAP_API_SECRET ?? "",
  },
  assetId: "261336857817713630688382311349658711122006440411137",
  chainId: 84532,
  contracts: {
    exchange: "0x...",
    ledger: "0x...",
    settlementToken: "0x...",
  },
  quote: {
    levelsPerSide: 5,
    ladderModel: "equidistant",
    logitHalfSpread: 0.5,
  },
  risk: {
    maxContractExposurePct: 5,
    maxCapitalExposurePct: 10,
    inventoryMaxAbs: 100 * 1_000_000,
  },
};

const configurationErrors = validateTradingBotOptions(options);
if (configurationErrors.length > 0) {
  throw new Error(configurationErrors.join("; "));
}

const bot = new TradingBot(options);

async function shutdown() {
  await bot.stop();
}

process.once("SIGINT", () => void shutdown());
process.once("SIGTERM", () => void shutdown());

await bot.start();
```

The complete source template is in
[`examples/library/create-bot.ts`](examples/library/create-bot.ts); replace its
asset and contract placeholders before connecting to an exchange.

`start()` subscribes to market-data feeds and begins the runtime coordinator.
`stop()` stops new work, closes feeds, and attempts to cancel open orders. Wrap
both in your application's error reporting and process supervisor.

The package root intentionally exports only the supported application API:
`TradingBot`, `validateTradingBotOptions`, `TradingBotOptions`,
`TradingBotStatus`, `ContractAddresses`, `LogLevel`, `AggressionModel`, and
`Side`. Runtime internals are not public API.

Installing this package does not install or start a command-line bot process.
`src/main.ts`, `trading_bot.sh`, and `bots.config.cjs` are repository deployment
tools. Import `TradingBot` from the package root when embedding a bot in your
own application.

Imported `TradingBot` instances use stable library defaults for omitted optional
settings; they do not inherit strategy settings from the host process
environment. For repeatable deployments, supply every trading-critical option
explicitly and use a secrets manager or your deployment platform's protected
environment injection for the wallet and API credentials.

### Prices, sizes, and modes

Prices use GammaSwap protocol units: `1,000` is $0.001 and `999,000` is
$0.999. Contract sizes use one million protocol units per contract. Orders
submitted by this bot require whole-unit sizes: the minimum and lot increment are both `1,000,000`
protocol units (one contract, representing 1 USDC at settlement). Size caps
`maxOrderSize` and `aggression.maxAggressQty` must also be multiples of
`1,000,000`. Prices and collateral amounts can still be fractional USDC. The
bot does not convert ordinary dollar amounts for you.

The bot operates in one of two mutually exclusive modes. `isTaker: false`
(the default) runs maker mode: passive ALO quote maintenance only. Setting
`isTaker: true` runs taker mode: the configured aggression strategy and IOC
orders only; passive quote maintenance is disabled. The standalone repository
runner maps `IS_TAKER` from its environment to this option. Maker and taker
bots should normally use separate accounts so their balances, inventories, and
risk limits remain independent. `aggression.model` selects the taker strategy and
supports `edge`, `mean-reversion`, and `edge-with-fallback`.

Each `TradingBot` instance owns its configuration, runtime state, order
intents, cooldowns, and websocket feeds, so multiple independent bots can run
in the same process. The current implementation creates private websocket
connections per bot; websocket multiplexing can be added separately later.

## Constrain maker quotes with Predict.fun

For the standalone runner, copy the `PREDICT_*` section from the
[maker env template](examples/env/.env.maker.example) into the profile's env
file, such as `.env.maker1`. Set `PREDICT_QUOTE_FILTER_ENABLED=true`, supply
your `PREDICT_API_KEY`, and map the GammaSwap expiration times in Unix seconds
to matching Predict.fun market IDs and outcomes in `PREDICT_MARKET_MAP`. The
runner uses the profile's `ASSET_ID` for every entry and reads the map on startup.
If an expiration is unmapped, the configured filter treats the feed as unavailable
and suppresses both sides. Include the active round and any upcoming rounds you
want the maker to quote before restarting it.

To roll out the filter to an existing `maker1-bot` PM2 process, build and restart
that profile, then check its quote status.

```bash
pnpm build
pm2 restart maker1-bot
pnpm bot quote --bot maker1
```

Check the bot log for the selected market ID and outcome. In the quote status,
check `externalQuote.snapshot` for the external prices and verification time in
Unix milliseconds, and `externalQuote.bounds` for the bid cap and ask floor in
protocol price units. A null bound means the filter currently suppresses that
side. To roll back, set `PREDICT_QUOTE_FILTER_ENABLED=false` in `.env.maker1`
and run `pm2 restart maker1-bot` again.

For an application embedding the library, use the options below.

Pass a `createPredictTopOfBookFeed()` instance to `TradingBotOptions.externalQuoteFilter`.
Map each GammaSwap asset and epoch to the Predict.fun market and outcome that
share its expiration and settlement rules. An unmapped epoch has no external quote.

```ts
import { createPredictTopOfBookFeed } from "@gammaswap/v2-tradingbot";

const externalQuoteFilter = {
  feed: createPredictTopOfBookFeed({
    apiKey: predictApiKey,
    websocket: true,
    pollMs: 1_000,
    resolveMarket: ({ assetId, epoch, expiration }) =>
      assetId === matchedAssetId && epoch === matchedEpoch && expiration === matchedExpiration
        ? { marketId: predictMarketId, outcome: "yes" }
        : undefined,
  }),
  bufferTicks: 1,
  staleAfterMs: 3_000,
};
```

Pass `externalQuoteFilter` alongside the other bot options. With `websocket: true`,
the adapter streams best prices and uses REST to verify market status and quiet
books. A disconnect clears the quote until the adapter reconnects and verifies
the market again. The adapter uses REST polling by default. Both modes convert
YES prices to NO when requested and report unavailable on an unsuccessful poll.
Choose `pollMs` and `staleAfterMs` for your API budget and expected latency.
[Predict.fun rate limits](https://dev.predict.fun/resources/rate-limits)

## Control a repository-run bot

The executable started by `main.ts` exposes a local control socket. With PM2,
the socket name is derived from `BOT_NAME`, so these
commands query the corresponding bot:

```bash
pnpm bot status --bot maker1
pnpm bot quote --bot maker1
pnpm bot fair-value --bot maker1
pnpm bot health --bot maker1
```

For example, `--bot maker1` connects to the exact socket file
`/tmp/gammaswap-maker1-bot.sock`. The `gammaswap-` prefix and `.sock` suffix
are part of the filename; `/tmp` is only the containing directory.

The `--bot maker1` argument maps to the `maker1-bot` PM2 profile. The status
response includes the current asset and epoch, expiration, inventory and
balances, pending-order count, book timing, oracle connection/staleness, and
the current fair-value and quote-model estimates. The `quote` command prints
the latest quoting-model snapshot, including `gamma`, `inventorySkew`, the
calculated bid and ask, and the total `bidSize` and `askSize` before ladder
distribution. Within `quoteModel`, `bookMid`, `referencePrice`, `bidSize`, and
`askSize` are protocol-scale big integer values represented as JavaScript numbers
(the same values used internally for bigint-based protocol arithmetic).
`calculatedBid`, `calculatedAsk`, and `calculatedMid` are normalized decimal
probabilities between 0 and 1. Protocol integers such as oracle prices and
epochs are returned as strings to preserve precision. `fair-value` returns the
fair-value estimate, oracle information, and the best available reference
price. These commands do not submit, cancel, or modify orders.

On a maker bot using `LADDER_PRICE_MODEL=2`, set or reset near spacing while
the bot is running.

```bash
pnpm bot ladder set --near-ticks 10 --bot maker1
pnpm bot ladder reset --bot maker1
```

`set` accepts 1–499 whole ticks per side and prints the active override as
`ladderNearTicksOverride`. `reset` prints `null` and restores automatic spacing,
including expiry widening. The response confirms the setting in memory. Orders
are updated through normal quote maintenance, and a process restart clears the
override.

### Flatten a running bot's position

Use a sell floor for a long position or a buy ceiling for a short position.
Prices are in whole ticks. One lot is one contract. These commands use the
same bot name and socket as `status`.

```bash
pnpm bot flatten start --sell-floor-ticks "$SELL_FLOOR_TICKS" --max-lots "$MAX_CLOSE_LOTS" --bot maker1
pnpm bot flatten start --buy-ceiling-ticks "$BUY_CEILING_TICKS" --max-lots "$MAX_CLOSE_LOTS" --bot maker1
pnpm bot flatten status --bot maker1
pnpm bot flatten resume --bot maker1
```

Run one `start` command. It pauses normal trading, cancels resting orders, and
starts closing the position at the specified price limit. `--max-lots` caps
each attempt. The bot also applies its configured order-size limits. Status
reports the target epoch, signed remaining inventory in protocol size units,
the phase (`inactive`, `draining`, `closing`, `flat`, `blocked`, or `paused`), and any reason the bot
is waiting. After confirming a flat position, the bot stays paused until
`resume`. Resuming requires reconciled orders and inventory and can re-enable
trading with a remaining position.

The bot saves a pause marker before acknowledging `start`. On restart it
reports `paused` and reconciles orders and inventory. Send a fresh `start` with
closing limits to continue flattening, or `resume` to clear the marker and
return to normal trading. The bot stores the marker under
`$XDG_STATE_HOME/gammaswap/v2-tradingbot` (default `$HOME/.local/state/gammaswap/v2-tradingbot`),
keyed by socket name, chain, wallet, and asset. Set `FLATTEN_PAUSE_PATH` to use a
specific persistent file, or pass `flattenPausePath` when embedding the bot.

By default sockets are created under `/tmp` with this naming pattern:
`/tmp/gammaswap-<bot-name>-bot.sock`. To use another directory, set
`CONTROL_SOCKET_DIR` consistently in the PM2 profile and when invoking the CLI:

```bash
CONTROL_SOCKET_DIR=/var/run/gammaswap pnpm bot status --bot maker1
```

The directory must already exist and be writable by the bot process. A custom
`CONTROL_SOCKET_PATH` can also be supplied to the process running `main.ts`.

### Control socket security and platform support

The control endpoint is a local Unix domain socket, not a TCP or HTTP service.
It is created only when `controlSocketPath` is supplied to `TradingBot` (the
repository runner supplies it through `CONTROL_SOCKET_PATH` or derives it from
`BOT_NAME`). The repository CLI is one client; any local program with access to
the socket can send the same newline-delimited JSON requests directly, for
example:

```json
{ "command": "status" }
```

The socket is created with `0600` permissions. Any process running as the
bot's operating-system user, as well as root, can use it. The socket relies
on filesystem permissions for access control.

For maker bots using `LADDER_PRICE_MODEL=2`, local socket clients can send
`{"command":"ladder-set","nearTicks":10}` to set the distance from the quote
midpoint to the closest level on each side. `nearTicks` accepts whole numbers
from 1 to 499. The override replaces expiry-based spacing until the process
restarts or a client sends `{"command":"ladder-reset"}`. A successful reply
reports `ladderNearTicksOverride` as a number or `null`. The bot then reprices
through its normal quote maintenance flow, subject to price and trading guards.

This control-socket and standalone-runner setup is currently supported on
Linux, macOS, and other POSIX-style systems. The default `/tmp` path, shell
runner, PM2 configuration, and Unix permission model do not constitute Windows
support. Windows would require a separate named-pipe implementation and
Windows-specific runner and permission handling.

## Standalone runner strategy configuration

The repository runner reads strategy settings from the selected `.env` file
and maps them into `TradingBotOptions` before constructing the bot. Package
consumers set the same values directly in their options object. Prices are
represented internally in protocol price units, where
`1,000` is `0.1` cents (`$0.001`) and `999,000` is `99.9` cents (`$0.999`).
Sizes and inventories are represented internally in protocol size units; one
contract is `1,000,000` units. The descriptions below refer to the current
implementation.

### Choosing maker or taker mode

```env
IS_TAKER=false
```

`IS_TAKER=false` (the default) runs maker mode. The bot maintains passive ALO
quote ladders and does not submit aggression orders. `IS_TAKER=true` runs
taker mode. The bot submits IOC aggression orders and does not maintain a
passive quote ladder. These modes should normally use separate accounts so
their balances, inventories, and risk limits are independent.

### Maker / quoting model

The maker model is a passive market-making strategy. It first chooses a
reference price from the fresh fair value and the order-book midpoint:

```text
referencePrice = FAIR_VALUE_WEIGHT * fairValue
               + (1 - FAIR_VALUE_WEIGHT) * bookMid
```

If the oracle fair value is disabled or unavailable, a fresh order-book
midpoint is required. The reference price is then adjusted for inventory in
logit space:

```text
p = referencePrice / 1,000,000
gamma(t) = gamma_0 + (gamma_max - gamma_0) * (1 - t / T)^B
skew = gamma(t) * inventory * p * (1 - p)
logitCenter = ln(p / (1 - p)) - skew
logitBid = logitCenter - LOGIT_HALF_SPREAD
logitAsk = logitCenter + LOGIT_HALF_SPREAD
bid = 1 / (1 + exp(-logitBid))
ask = 1 / (1 + exp(-logitAsk))
```

The logits are converted back to probabilities to produce the initial bid and
ask. Positive inventory creates a positive skew and shifts both quotes lower,
encouraging the bot to reduce a long position. Negative inventory shifts the
quotes higher, encouraging the bot to reduce a short position. The resulting
prices are used to build passive ALO ladder levels and are clamped to the hard
protocol price range.

The ladder price formulas are:

```text
Equidistant model:
  m = book midpoint, or referencePrice when the book has no quotes
  bidEnd = min(referencePrice, m)
  askEnd = max(referencePrice, m)
  f_i = i / (LEVELS_PER_SIDE - 1)
  bid_i = roundToTick(calculatedBid + (bidEnd - calculatedBid) * f_i)
  ask_i = roundToTick(calculatedAsk + (askEnd - calculatedAsk) * f_i)

Growth-space model:
  center = (calculatedBid + calculatedAsk) / 2
  distance_i = LEVEL_SPACING_NEAR * LEVEL_SPACING_GROWTH^i
  bid_i = roundToTick(center - distance_i)
  ask_i = roundToTick(center + distance_i)
```

The equidistant model interpolates between the calculated best prices and the
reference/book range. The growth-space model expands each successive level
away from the calculated center. Prices are rounded to protocol ticks,
deduplicated, and removed if they violate hard bounds or would be marketable
as ALO orders, so the final number of levels can be lower than requested.

The ladder can be configured with:

```env
LADDER_PRICE_MODEL=1
LEVELS_PER_SIDE=5
LEVEL_SPACING_NEAR=2000
LEVEL_SPACING_GROWTH=1.5
```

`LADDER_PRICE_MODEL=1` selects the equidistant model. It distributes the
available range evenly across the requested levels. `LADDER_PRICE_MODEL=2`
selects the growth-space model, where successive distances grow by
`LEVEL_SPACING_GROWTH`. Increasing `LEVELS_PER_SIDE` creates more passive
orders; decreasing it creates fewer. `LEVEL_SPACING_NEAR` controls the first
growth-space distance, while `LEVEL_SPACING_GROWTH` controls how quickly later
levels spread out. These spacing settings have no effect when using the
equidistant model.

For growth-space maker quotes, these settings widen the distance of the
innermost target from the quote center when fresh oracle fair value is near 50%
and expiration is close:

```env
QUOTE_EXPIRY_WIDEN_WINDOW_SECONDS=60
QUOTE_EXPIRY_WIDEN_MAX_HALF_SPREAD_TICKS=250
QUOTE_EXPIRY_WIDEN_FAIR_VALUE_BAND_TICKS=500
QUOTE_EXPIRY_WIDEN_EXPONENT=2
```

The window defaults to 60 seconds. Set it to zero to disable widening. With
these settings, the half-spread approaches 25¢ at 50% fair value just before
expiry. The cap applies to the innermost target before tick rounding and price
filters. In the widening window the bot checks spacing each second, and while
widening is active an outward move of one tick can qualify for replacement.

`QUOTE_EXPIRY_WIDEN_FAIR_VALUE_BAND_TICKS` sets the distance on each side of
50% fair value where the taper reaches zero extra widening. Each tick is 0.1
percentage points. A 150-tick band returns to base spacing at 35% and 65%.
The default of 500 ticks reaches 0% and 100%, keeping about 33% of the extra
widening at 70% fair value and about 0.02% at 99%, at any given time remaining.
A larger band retains more widening at the same distance from 50%.

The ladder range is constrained by the reference price, the usable book
midpoint, and the protocol limits:

```env
HARD_MIN_PRICE=1000
HARD_MAX_PRICE=999000
```

Increasing `HARD_MIN_PRICE` removes lower bid/ask levels from consideration;
decreasing it permits more lower prices, but it can never go below the
protocol minimum. Increasing `HARD_MAX_PRICE` permits higher levels;
decreasing it removes higher levels. These are safety bounds rather than
ordinary strategy preferences. The bot also avoids submitting marketable ALO
bids below the hard minimum or asks above the hard maximum.

The total size assigned to each side is calculated before it is distributed
across the ladder:

```text
H(t) = H_0 * [1 - (1 - t / T)^k]^A
bidSize = max(0, inventoryTarget + H(t) - currentInventory)
askSize = max(0, currentInventory - inventoryTarget + H(t))
```

`H_0` is derived from account balance and `MAX_CONTRACT_EXPOSURE_PCT`; it is
not an independent environment variable. The calculated side total is then
distributed with more quantity on the levels farthest from the best bid or
ask and less quantity near the current price.

The maker sizing settings are:

```env
MAX_CONTRACT_EXPOSURE_PCT=5
TOTAL_SIZE_DECAY_K=2
TOTAL_SIZE_DECAY_A=0.5
TOTAL_SIZE_TIME_BUCKET_SECONDS=5
QUOTE_SIZE_CONCAVITY=1
INV_TARGET=0
INV_MAX_ABS=5000000000
```

- `MAX_CONTRACT_EXPOSURE_PCT` determines the maximum starting contract
  allocation on each side as a percentage of account balance. Increasing it
  permits larger inventory; decreasing it reduces the total quote size. It is
  capped by the configured inventory limit.
- `TOTAL_SIZE_DECAY_K` controls how long the bot stays near full size during
  the epoch. Increasing it keeps size near `H_0` longer and concentrates the
  reduction closer to expiration.
- `TOTAL_SIZE_DECAY_A` controls the collapse near expiration. Values closer to
  zero make the final reduction more abrupt; values closer to one make the
  decay smoother.
- `TOTAL_SIZE_TIME_BUCKET_SECONDS` controls how often the remaining-time
  calculation changes. Increasing it reduces updates but makes the size curve
  coarser; decreasing it makes the curve more responsive.
- `QUOTE_SIZE_CONCAVITY` controls the distribution across levels. `1` is
  approximately linear; values above `1` allocate relatively more to outer
  levels, while values below `1` make the distribution flatter.
- `INV_TARGET` is the signed inventory target. A positive value targets a long
  position; a negative value targets a short position.
- `INV_MAX_ABS` is the maximum absolute signed inventory used by the quote and
  aggression risk checks. Increasing it permits more inventory; decreasing it
  makes the bot reduce or avoid positions sooner.

The complete time-dependent size formula is:

```text
t_bucket = min(T, ceil(t / TOTAL_SIZE_TIME_BUCKET_SECONDS)
                   * TOTAL_SIZE_TIME_BUCKET_SECONDS)
H_0 = accountBalance * MAX_CONTRACT_EXPOSURE_PCT / 100
H(t) = H_0 * [1 - (1 - t_bucket / T)^TOTAL_SIZE_DECAY_K]
             ^TOTAL_SIZE_DECAY_A
bidTotal = max(0, INV_TARGET + H(t) - currentInventory)
askTotal = max(0, currentInventory - INV_TARGET + H(t))
```

The side totals are allocated using distance-based weights:

```text
bestBid = max(bid ladder prices)
bestAsk = min(ask ladder prices)
d_i = abs(price_i - bestPrice)
u_i = d_i / max(d_i)
w_i = (1 + u_i)^QUOTE_SIZE_CONCAVITY
size_i = totalSideSize * w_i / sum(w_i)
```

Side totals are rounded down to whole-unit lots (`1,000,000` protocol units
per lot) before allocation. Largest-remainder rounding preserves that rounded
total whenever usable prices exist. Totals below one unit produce no orders;
when there are fewer lots than price levels, some levels receive zero size.
The order planner rounds requested sizes up to whole lots, then rounds down
when capping them to available collateral. An order is skipped if collateral
cannot fund one whole unit.

The quote price risk settings are:

```env
RISK_AVERSION_GAMMA_0=1e-9
RISK_AVERSION_GAMMA_MAX=1e-8
RISK_AVERSION_B=5
LOGIT_HALF_SPREAD=0.5
```

- `RISK_AVERSION_GAMMA_0` is the inventory-risk sensitivity at the beginning
  of an epoch. Increasing it makes inventory skew affect quotes earlier and
  more strongly.
- `RISK_AVERSION_GAMMA_MAX` is the sensitivity near expiration. Increasing it
  makes the bot push quotes farther away from an existing inventory position
  as settlement approaches.
- `RISK_AVERSION_B` controls the timing of the increase. Larger values keep
  gamma closer to `gamma_0` for longer and make the increase more concentrated
  near expiration.
- `LOGIT_HALF_SPREAD` is the half-spread in logit units. Increasing it widens
  the bid/ask separation; decreasing it narrows the separation.

### Taker / aggression model

The taker model is an active strategy. It sends IOC orders that cross the
spread when its selected model recommends a trade. IOC means any unfilled
remainder is cancelled by the exchange; the bot does not maintain a passive
ladder in taker mode.

Select the aggression strategy with:

```env
AGGRESSION_MODEL=edge-with-fallback
```

The supported values are:

- `edge`: uses the oracle-derived fair value when it is fresh. It buys when
  fair value is sufficiently above the best ask and sells when it is
  sufficiently below the best bid. If there is no qualifying edge, it does
  nothing.
- `mean-reversion`: uses the order-book midpoint relative to
  `AGGRESSION_CENTER_PRICE`.
  It buys more often below the center and sells more often above the center.
  Inventory skew adjusts the probability to discourage increasing an existing
  position.
- `edge-with-fallback`: tries the fair-value edge model first and uses the
  mean-reversion model when no fair-value edge is available.

The edge model calculates:

```text
buyEdge = referencePrice - bestAsk
sellEdge = bestBid - referencePrice
minimumEdge = FAIR_VALUE_MIN_EDGE_TICKS * protocolTickSize
```

It sends a buy for the strongest qualifying buy edge, a sell for the strongest
qualifying sell edge, and no IOC order when neither edge reaches the minimum.

The fair-value edge threshold is configured with:

```env
FAIR_VALUE_MIN_EDGE_TICKS=2
```

Increasing this value requires a larger edge before an IOC trade is sent and
reduces aggression. Decreasing it makes trades possible with smaller edges.
This setting affects the `edge` portion of the aggression model; it does not
change the maker fair-value calculation.

The mean-reversion settings are:

```env
AGGRESSION_CENTER_PRICE=500000
AGGRESSION_UPPER_ANCHOR_PRICE=700000
MEANREV_K=2
INV_SKEW_STRENGTH=0.35
EXTREME_PUSH_PROB=0.10
```

- `AGGRESSION_CENTER_PRICE` is the protocol price around which the
  mean-reversion model operates. Increasing it makes more market prices appear
  below center and therefore increases the model's tendency to buy; decreasing
  it has the opposite effect.
- `AGGRESSION_UPPER_ANCHOR_PRICE` defines the upper reference point used to
  scale the midpoint's distance from `AGGRESSION_CENTER_PRICE`. It is not a
  hard price ceiling and does not prevent trading above this value. Increasing
  it makes a given midpoint deviation produce a smaller normalized signal;
  decreasing it makes the same deviation produce a stronger signal. It must
  not be lower than `AGGRESSION_CENTER_PRICE` and must remain within the
  protocol price range.
- `MEANREV_K` controls the strength of the response to the midpoint’s distance
  from center. Increasing it makes the buy/sell probability move more quickly
  toward its directional extreme; decreasing it makes the response weaker.
- `INV_SKEW_STRENGTH` controls the inventory correction in the aggression
  probability. Increasing it more strongly favors selling when long and buying
  when short. Zero disables this probability adjustment.
- `EXTREME_PUSH_PROB` is the probability of reversing the normal mean-reversion
  recommendation. Setting it to `0` disables that reversal and leaves only
  mean reversion plus inventory correction. A value greater than `0` and less
  than `1` introduces probabilistic outward, momentum-like trades. It applies
  to the mean-reversion fallback, not to the fair-value edge decision.

The mean-reversion model calculates the following normalized signal. The upper
anchor determines the normalization range; it is a strategy scaling parameter,
not an execution limit:

```text
x = (midPrice - AGGRESSION_CENTER_PRICE)
    / max(1e-9, AGGRESSION_UPPER_ANCHOR_PRICE - AGGRESSION_CENTER_PRICE)
x = clamp(x, -2, 2)
inventoryNorm = clamp(
    (currentInventory - INV_TARGET) / INV_MAX_ABS,
    -1, 1
)
pBuy = 0.5 - 0.5 * tanh(MEANREV_K * x)
pBuy = pBuy - INV_SKEW_STRENGTH * inventoryNorm * 0.5
pBuy = clamp(pBuy, 0.02, 0.98)
```

A random draw below `pBuy` selects a buy; otherwise it selects a sell. A
positive `x` means the midpoint is above `AGGRESSION_CENTER_PRICE`, making
selling more likely. A negative `x` makes buying more likely.
`EXTREME_PUSH_PROB` can
reverse this recommendation before the probability draw.

Neither `AGGRESSION_CENTER_PRICE` nor `AGGRESSION_UPPER_ANCHOR_PRICE` is a
hard execution limit. Quote and order bounds are controlled separately by
`HARD_MIN_PRICE`, `HARD_MAX_PRICE`, and the risk settings.

Aggression timing and order sizing are configured with:

```env
AGGRESS_MS=300000
AGGRESS_JITTER_MS=12000
WIPE_LEVELS=2
SLIP_BUFFER=0.15
MAX_AGGRESS_QTY=500000000
```

- `AGGRESS_MS` is the base delay between aggression attempts. Increasing it
  reduces trading frequency; decreasing it allows checks more often.
- `AGGRESS_JITTER_MS` adds a random timing adjustment to the base delay.
  Increasing it makes attempts less predictable; setting it to zero removes
  the timing variation.
- `WIPE_LEVELS` determines how many opposing book levels are included when
  sizing an IOC order. Increasing it targets more depth and potentially larger
  trades; decreasing it targets less depth.
- `SLIP_BUFFER` adds quantity beyond the observed opposing depth to account for
  the book changing before submission. Increasing it requests more quantity;
  decreasing it requests less.
- `MAX_AGGRESS_QTY` is the hard maximum quantity for one aggression order.
  Increasing it permits larger IOC orders, subject to the other risk and
  protocol limits; decreasing it caps them sooner.

### Shared risk and fair-value settings

These settings can affect either mode:

```env
USE_ORACLE_FAIR_VALUE=true
FAIR_VALUE_VOL=0.80
FAIR_VALUE_WEIGHT=1.0
FAIR_VALUE_PAYS_ABOVE_STRIKE=true
REQUIRE_FRESH_FAIR_VALUE=true
FAIR_VALUE_STALE_MS=45000
ORACLE_NOTIFY_MIN_CHANGE_TICKS=2
ORACLE_NOTIFY_INTERVAL_MS=500
MAX_CAPITAL_EXPOSURE_PERCENT=70
BASE_RESERVE_MIN=1500000000
```

`USE_ORACLE_FAIR_VALUE` enables the oracle fair-value model. When disabled,
maker reference pricing uses the fresh book midpoint and taker aggression uses
its configured non-oracle model. `FAIR_VALUE_VOL` controls the volatility
input to the fair-value probability: higher volatility generally makes the
probability less sensitive to the spot/strike difference, while lower
volatility makes it more decisive. `FAIR_VALUE_WEIGHT` controls how much the
maker reference price follows the oracle value versus the book midpoint.
Increasing it favors the oracle; decreasing it favors the book. The same fair
value is used by the taker edge model.

The oracle fair-value calculation used by the maker reference price and the
taker edge model is:

```text
tau = expiresInSeconds / secondsPerYear
d2 = [ln(spot / strike) - 0.5 * FAIR_VALUE_VOL^2 * tau]
     / [FAIR_VALUE_VOL * sqrt(tau)]
P(aboveStrike) = NormalCDF(d2)
P(pays) = P(aboveStrike), when FAIR_VALUE_PAYS_ABOVE_STRIKE=true
P(pays) = 1 - P(aboveStrike), otherwise
fairValue = roundToTick(P(pays) * 1,000,000)
```

`FAIR_VALUE_PAYS_ABOVE_STRIKE` chooses whether the market pays when the
underlying finishes above or below the strike. `REQUIRE_FRESH_FAIR_VALUE`
pauses trading when an oracle fair value is required but unavailable.
`FAIR_VALUE_STALE_MS` defines freshness using the age of
`STATE.fairValue.updatedAtMs`; increasing it allows older fair values, while
decreasing it makes the bot pause sooner.

`ORACLE_NOTIFY_MIN_CHANGE_TICKS` must be a positive integer and defaults to 2.
`ORACLE_NOTIFY_INTERVAL_MS` must be a positive finite number and defaults to
500 milliseconds. Every oracle price updates fair value immediately; a
coordinator notification is emitted when fair value moves by the tick threshold
since the last notification or the interval has elapsed when a new price arrives.
Significant moves can notify before the interval. First updates, stale/recovery
transitions, and epoch changes notify immediately. Package consumers configure
these through `fairValue.notifyMinChangeTicks` and `fairValue.notifyIntervalMs`.

`PRIVATE_REFRESH_MS` sets the interval between routine reconciliations of pending
orders, balance, and position. It defaults to 15000 milliseconds. Package consumers
can set `privateRefreshMs` per bot.

`QUOTE_REPRICE_TICKS` sets the minimum price move for replacing a resting quote
or reconsidering target prices during an active batch. The threshold is inclusive
and must be a positive integer. The default of 10 ticks is one cent. Set it to
20 for two cents, or use `quote.repriceTicks` when constructing a bot.

`QUOTE_RESIZE_UNITS` sets the minimum difference between a resting order’s
remaining size and its target size that triggers replacement. It defaults to
11 whole units and accepts positive integers. A difference of exactly the
configured size qualifies. Package consumers can set `quote.resizeUnits`.

`MAX_CAPITAL_EXPOSURE_PERCENT` limits the percentage of account collateral
available to the order planner. `BASE_RESERVE_MIN` is an absolute balance floor
that remains unavailable. Increasing either setting generally permits more
orders; decreasing either makes collateral checks more restrictive. These
settings limit available collateral and are separate from the contract-count
limit controlled by `MAX_CONTRACT_EXPOSURE_PCT`.

## Example environment files

Safe templates are provided in `examples/env/`:

```text
examples/env/.env.maker.example
examples/env/.env.taker.example
```

The maker template configures passive ALO quoting with `IS_TAKER=false`. The
taker template configures IOC aggression with `IS_TAKER=true`. They contain
placeholders only and must be copied and customized before use:

```bash
cp examples/env/.env.maker.example .env.maker1
cp examples/env/.env.taker.example .env.taker1
```

Edit the copied files and replace the wallet credential, API credentials, asset
ID, and contract-address placeholders:

```bash
nano .env.maker1
nano .env.taker1
```

The PM2 profiles already map `maker1-bot` to `.env.maker1` and `taker1-bot`
to `.env.taker1`. Create additional copies as `.env.maker2`, `.env.taker2`,
and so on for the remaining profiles. Do not commit the copied `.env.*`
files; they contain secrets and are ignored by Git. The templates use the
application’s protocol units for prices and sizes, and omitted settings use
the defaults from `src/config/config.ts`.

### Standalone wallet credentials

The repository runner accepts either `PRIVATE_KEY` or `MNEMONIC`. When both
are present, `PRIVATE_KEY` takes precedence and the mnemonic settings are
ignored. When only `MNEMONIC` is present, `WALLET_INDEX` selects its derived
account and defaults to `0` when omitted:

```env
# Private key takes precedence when both variables are set.
PRIVATE_KEY=
MNEMONIC=replace-with-wallet-mnemonic
WALLET_INDEX=0
```

Keep exactly one credential in a production environment whenever possible.
Store private keys and mnemonics only in a secrets manager or protected
environment injection; never commit them to source control. This applies only
to the repository’s standalone runner. Applications using the npm library pass
an ethers `Wallet` directly in `TradingBotOptions`.

## Run this repository's standalone bot processes with PM2

Install PM2 globally with Node.js 20 or newer:

```bash
npm install pm2@latest -g
```

The repository includes `bots.config.cjs`, which starts the bot profiles
through the shared `trading_bot.sh` script. Each profile selects its own
environment file, such as `.env.asset1`, `.env.asset2`, or `.env.asset3`:

```bash
pm2 start bots.config.cjs
```

Start only selected bots with `--only`:

```bash
pm2 start bots.config.cjs --only asset1-bot
pm2 start bots.config.cjs --only asset1-bot,asset2-bot
```

Manage the bots independently by name:

```bash
pm2 list
pm2 logs asset1-bot
pm2 restart asset2-bot
pm2 stop asset1-bot asset2-bot asset3-bot
```

Each bot is configured with a 30-second `kill_timeout`. When stopped with
`pm2 stop`, PM2 sends `SIGINT`, allowing the bot to stop its coordinator,
close its feeds, submit cancel-all requests, and verify pending orders before
exiting. The timeout gives that cleanup enough time to complete. PM2 will
eventually force-kill a process that does not exit within the configured
timeout.

PM2 writes each bot's output to a dedicated directory configured in
`bots.config.cjs`:

```text
logs/maker1-bot.log
logs/maker1-bot-error.log
logs/taker1-bot.log
logs/taker1-bot-error.log
logs/maker2-bot.log
logs/maker2-bot-error.log
logs/taker2-bot.log
logs/taker2-bot-error.log
logs/maker3-bot.log
logs/maker3-bot-error.log
logs/taker3-bot.log
logs/taker3-bot-error.log
```

The shell script does not redirect output itself. It forwards stdout and
stderr to PM2, which owns these files. Install PM2's optional log-rotation
module to rotate them daily and when they reach 100 MB:

```bash
pm2 install pm2-logrotate
pm2 set pm2-logrotate:rotateInterval "0 0 * * *"
pm2 set pm2-logrotate:max_size 50M
pm2 set pm2-logrotate:retain 14
pm2 set pm2-logrotate:compress true
```

The active log files remain in `logs/`; rotated files receive date-based
suffixes and older compressed files are retained according to the configured
retention count. Recreate existing PM2 processes after changing
`bots.config.cjs` so PM2 loads the new output paths:

```bash
pm2 delete maker1-bot taker1-bot maker2-bot taker2-bot maker3-bot taker3-bot
pm2 start bots.config.cjs
```
