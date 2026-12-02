# WebSocket API

The market WebSocket publishes order, trade, cancel, resolution, and resolution attempt updates for subscribed `assetId` values.
This document describes the direct WebSocket protocol for clients that send and receive raw JSON messages.

Default local base URL:

```text
ws://127.0.0.1:4000
```

Production base URL:

```text
wss://external-api.gammaswap.com/ws/
```

## Local Direct Client

This repository includes a direct WebSocket client script at `scripts/api/wsBookTest.ts`.

Run it from the repository root:

```bash
ASSET_ID=1 WS_SERVICE_URL=ws://127.0.0.1:4000 pnpm api:ws:book
```

Environment variables:

| Variable          | Default                                               | Description                                                 |
| ----------------- | ----------------------------------------------------- | ----------------------------------------------------------- |
| `ASSET_ID`        | `261336857817713630688382311349658711122006440411137` | Asset id to subscribe to.                                   |
| `WS_SERVICE_URL`  | `ws://127.0.0.1:4000`                                 | Full WebSocket service URL when `WS_SERVICE_PORT` is unset. |
| `WS_SERVICE_PORT` | `4000`                                                | Local port used to build the default `WS_SERVICE_URL`.      |

The script opens `WS_SERVICE_URL`, sends this subscription after the socket opens, prints every received message, logs protocol ping frames, and logs socket errors or close events:

```json
{
  "type": "subscribe",
  "assetId": "1"
}
```

## Connection Flow

1. Open a WebSocket connection.
2. Wait for the `connected` control message.
3. Send a `subscribe` message for at least one `assetId`.
4. Read `subscribed`, `error`, and market update messages.
5. Optionally send more `subscribe` or `unsubscribe` messages on the same socket.

## Client Messages

### Subscribe

Subscribe to market updates for all epochs of one asset:

```json
{
  "type": "subscribe",
  "assetId": "1"
}
```

### Unsubscribe

Stop receiving market updates for one asset:

```json
{
  "type": "unsubscribe",
  "assetId": "1"
}
```

## Control Messages

### Connected

Sent after the socket opens:

```json
{
  "type": "connected",
  "message": "Send {\"type\":\"subscribe\",\"assetId\":\"...\"} to receive market updates"
}
```

### Subscribed

Sent after a successful subscription:

```json
{
  "type": "subscribed",
  "assetId": "1"
}
```

### Unsubscribed

Sent after a successful unsubscribe:

```json
{
  "type": "unsubscribed",
  "assetId": "1"
}
```

### Error

Sent when a client message cannot be handled:

```json
{
  "type": "error",
  "message": "AssetId 123 is not available"
}
```

## Market Updates

Every market update includes a `type` and a `data` object with `assetId` and
`epoch`. Order, trade, cancel, and resolution messages also carry the numeric
`seqId` for that `(data.assetId, data.epoch)` book. Compare it with the `seqId` in
the [REST book snapshot](API_DOCS.md#order-book) for the same pair. Follow the
[client reconciliation rules](#client-reconciliation-rules) when
loading a snapshot or handling a resolution.

### Order

```json
{
  "type": "order",
  "seqId": 123,
  "data": {
    "orderId": "0x1111111111111111111111111111111111111111111111111111111111111111",
    "assetId": "1",
    "epoch": "3",
    "price": "650000",
    "side": "sell",
    "size": "10000000",
    "arrivalTime": "1785142225",
    "tif": "GTC",
    "type": "limit"
  }
}
```

### Trade

`data.id` is the decimal-string journal sequence. A value of `"0"` means there
is no journal entry destined for the contract, as with a self-trade prevention
event. The envelope still carries the book's `seqId`.

```json
{
  "type": "trade",
  "seqId": 124,
  "data": {
    "id": "9001",
    "orderId": "0x2222222222222222222222222222222222222222222222222222222222222222",
    "assetId": "1",
    "epoch": "3",
    "price": "650000",
    "side": "buy",
    "size": "4000000",
    "arrivalTime": "1785142230",
    "fillPrice": "650000",
    "fill": "4000000",
    "tif": "GTC",
    "type": "limit"
  }
}
```

### Cancel

```json
{
  "type": "cancel",
  "seqId": 125,
  "data": {
    "orderId": "0x3333333333333333333333333333333333333333333333333333333333333333",
    "cancelId": "0x1111111111111111111111111111111111111111111111111111111111111111",
    "assetId": "1",
    "epoch": "3",
    "arrivalTime": "1785142265"
  }
}
```

### Resolution

`data.id` is the decimal-string journal sequence. A resolved epoch without fills
can report `"0"` here while still carrying a book `seqId` in the envelope.

```json
{
  "type": "resolution",
  "seqId": 126,
  "data": {
    "id": "9002",
    "orderId": "0x4444444444444444444444444444444444444444444444444444444444444444",
    "assetId": "1",
    "epoch": "3",
    "price": "65282497628",
    "arrivalTime": "1785142584"
  }
}
```

### Resolution attempt

A resolution attempt leaves the epoch open and carries no `seqId`. Its `price`
is a decimal string when the attempt has a candidate price and `null` otherwise.

```json
{
  "type": "resolution_attempt",
  "data": {
    "orderId": "0x5555555555555555555555555555555555555555555555555555555555555555",
    "assetId": "1",
    "epoch": "3",
    "price": null,
    "arrivalTime": "1785142570",
    "strategy": "1",
    "sources": "23043"
  }
}
```

## Heartbeat

The server sends WebSocket protocol-level ping frames. Standard browser WebSocket implementations and the Node `ws` client automatically respond with protocol pong frames.

Clients do not need to send application-level `{ "type": "pong" }` messages.

## Browser Example

```js
const ws = new WebSocket("ws://127.0.0.1:4000");

ws.addEventListener("open", () => {
  ws.send(JSON.stringify({ type: "subscribe", assetId: "1" }));
});

ws.addEventListener("message", (event) => {
  const message = JSON.parse(event.data);
  console.log(message);
});

ws.addEventListener("close", (event) => {
  console.log("closed", event.code, event.reason);
});
```

## Node `ws` Example

This is the same direct protocol used by `scripts/api/wsBookTest.ts`:

```js
import WebSocket from "ws";

const assetId = process.env.ASSET_ID || "1";
const websocketUrl = process.env.WS_SERVICE_URL || "ws://127.0.0.1:4000";
const ws = new WebSocket(websocketUrl);

ws.on("open", () => {
  ws.send(JSON.stringify({ type: "subscribe", assetId }));
});

ws.on("message", (message) => {
  console.log(message.toString());
});

ws.on("ping", () => {
  console.log("ping received");
});

ws.on("error", (error) => {
  console.error(error);
});

ws.on("close", () => {
  console.log("connection closed");
});
```

## Client Reconciliation Rules

Use [REST order book snapshots](API_DOCS.md#order-book) as the source of truth
and [WebSocket market updates](#market-updates) to keep a local book
current between snapshots. Keep a separate book and sequence for each
`(assetId, epoch)`. A WebSocket subscription covers all epochs of its asset.

### Startup

1. Subscribe to the asset and start buffering updates for the epochs you track.
2. After receiving `subscribed`, load `GET /book/:assetId/:epoch` for each tracked
   epoch. SDK callers use `subscribeOrderBook()` and `getOrderBook()`.
3. For each book, apply buffered updates for the matching `data.assetId` and
   `data.epoch` in sequence order, starting with updates newer than the snapshot
   `seqId`. Advance the local sequence after each update.

### Reconciliation

Reload the REST snapshot after reconnecting, switching books, detecting missed
updates or a sequence regression, or receiving an event that cannot be applied.
Discard the stale buffer and buffer incoming updates while fetching the fresh
snapshot. Resume from the new snapshot's sequence for the same book. WebSocket
delivery is not durable, so reconnecting can leave gaps in the stream.

A `resolution` update closes its epoch. Stop applying updates for that epoch,
discard its buffered updates, and refresh the snapshot. After the relayer retires
the book, REST returns an empty snapshot with `seqId: 0`. Use the resolution event
or the epoch's `isResolved` status from `GET /asset/:assetId/:epoch` to decide
whether to resume applying updates. A `resolution_attempt` leaves the epoch open
and has no book sequence.

### Position snapshots

A [REST position snapshot](API_DOCS.md#get-positionaccountassetidepoch)
reports `bookSeqId` as a decimal string. It gives the last book sequence reflected
in that position, or `"0"` when none has been recorded. Compare it as an integer
with a book snapshot or sequenced update for the same `(assetId, epoch)`. The SDK
exposes these sequence values as `bigint`.
