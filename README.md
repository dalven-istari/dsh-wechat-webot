# dsh-wechat-webot

English | [简体中文](./README.zh.md)

Standalone third-party **DeepSeek Harness (Cordis Bundle)** WeChat channel plugin powered by the public **WeChat WebOT** `webot.stream.v1` protocol.

- Website: https://wechatwe.bot
- Documentation: https://docs.wechatwe.bot
- Cloud API: `https://api.wechatwe.bot`
- Local Client OpenAPI: `http://127.0.0.1:28781`

## Features

- **Two-step `webot.stream.v1` protocol**: HTTP ticket exchange (`POST .../connections/open`) + WebSocket subprotocol upgrade (`Sec-WebSocket-Protocol: webot.stream.v1`, `X-Webot-Stream-Ticket`).
- **Reliable delivery**: Inbound events are acknowledged (`ack`) only after durable handoff to `ctx.agents`, with bounded deduplication by `eventId`/`serverId`.
- **Safe outbound retries**: `sendTextOnceOnDevice`, `sendImageOnDevice`, and `sendFileOnDevice` poll `read*OperationOnDevice` with the **same `operationId`** on `QUEUED`, `MAY_HAVE_SENT`, or `UNKNOWN`. Never generates a new `operationId` on ambiguous states.
- **DM & `@chatroom` routing**: Supports configurable `groupRequireMention` gating and `deliveryMode` (`followup` or `steer`).
- **Media & directory RPCs**: Image upload/send, chunked SHA-256 verified file upload/send, inbound media downloads (`bodyBase64`), self profile, conversations, contacts, chatrooms, and members.
- **Clean Cordis lifecycle**: Declares `inject = ["agents", "sessions"]`, exposes Zod + Schemastery-compatible `Config`, and manages every listener/socket/agent handle via `ctx.effect(...)`.
- **Reconnect discipline**: Reconnects with exponential jitter (or server `retryAfterMs`) using a fresh ticket when `retryable: true`; stops permanently on fatal errors (`401`, `403`, `409` `StreamConsumerOccupied`).

## How It Works

1. Exchanges a one-time ticket via `POST {baseUrl}/stream/v1/devices/{deviceId}/accounts/{accountId}/connections/open`, then opens a WebSocket connection using subprotocol `webot.stream.v1` and header `X-Webot-Stream-Ticket`.
2. Deduplicates inbound messages by `eventId`/`serverId`, applies `groupRequireMention` filtering for `@chatroom` group messages, hands them off to `ctx.agents` (`followup` or `steer`), and emits `ack` only after handoff completes.
3. Listens for `assistant/message` events on `session/event` and sends WeChat text replies; on `QUEUED`, `MAY_HAVE_SENT`, or `UNKNOWN`, polls `readTextOperationOnDevice` with the **same `operationId`** to avoid duplicate sends.
4. On retryable disconnects (`retryable: true`), repeats Step 1 for a fresh ticket and reconnects with backoff; on fatal errors (`401`, `403`, `409` `StreamConsumerOccupied`), stops reconnecting immediately and surfaces the fatal error.

## Installation

Requirements: Node.js `>=22.19.0`.

```bash
npm install dsh-wechat-webot
```

Add `dsh-wechat-webot` to your DeepSeek Harness profile bundle list, or load its `cordis.patch.yml`.

## Quick Configuration

Set the environment variables referenced by `cordis.patch.yml`:

```bash
export WEBOT_BASE_URL="https://api.wechatwe.bot"   # or http://127.0.0.1:28781 for local mode
export WEBOT_API_KEY="your-public-api-key"
export WEBOT_DEVICE_ID="dev_123456"
export WEBOT_ACCOUNT_ID="wxid_example"
export WEBOT_CONSUMER_ID="dsh-wechat-consumer-01" # 16..64 chars matching ^[A-Za-z0-9_-]{16,64}$
export WEBOT_GROUP_REQUIRE_MENTION="true"
export WEBOT_DELIVERY_MODE="followup"             # followup | steer
```

## Development

```bash
npm install
npm run typecheck
npm test
npm run build
```

See [docs/guide.md](./docs/guide.md) for the complete setup guide, Cloud & Local modes, DM/Group rules, media helpers, and troubleshooting (`401`/`403`/`409`/`UNKNOWN`).

## License

MIT © 2026 Dalven Istari
