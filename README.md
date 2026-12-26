# dsh-wechat-webot

Standalone third-party **DeepSeek Harness (Cordis Bundle)** WeChat channel plugin powered by the public **WeChat WebOT** `webot.stream.v1` protocol.

独立第三方 **DeepSeek Harness（Cordis Bundle）** 微信渠道插件，基于公开的 **WeChat WebOT** `webot.stream.v1` 协议连接云端或本机客户端。

- Website / 官网: https://wechatwe.bot
- Documentation / 文档: https://docs.wechatwe.bot
- Cloud API / 云端接口: `https://api.wechatwe.bot`
- Local Client OpenAPI / 本机接口: `http://127.0.0.1:28781`

## Features / 核心特性

- **Two-step `webot.stream.v1` protocol**: HTTP ticket exchange (`POST .../connections/open`) + WebSocket subprotocol upgrade (`Sec-WebSocket-Protocol: webot.stream.v1`, `X-Webot-Stream-Ticket`).
- **Reliable delivery**: Inbound events are acknowledged (`ack`) only after durable handoff to `ctx.agents`, with bounded deduplication by `eventId`/`serverId`.
- **Safe outbound retries**: `sendTextOnceOnDevice`, `sendImageOnDevice`, and `sendFileOnDevice` poll `read*OperationOnDevice` with the **same `operationId`** on `QUEUED`, `MAY_HAVE_SENT`, or `UNKNOWN`. Never generates a new `operationId` on ambiguous states.
- **DM & `@chatroom` routing**: Supports configurable `groupRequireMention` gating and `deliveryMode` (`followup` or `steer`).
- **Media & directory RPCs**: Image upload/send, chunked SHA-256 verified file upload/send, inbound media downloads (`bodyBase64`), self profile, conversations, contacts, chatrooms, and members.
- **Clean Cordis lifecycle**: Declares `inject = ["agents", "sessions"]`, exposes Zod + Schemastery-compatible `Config`, and manages every listener/socket/agent handle via `ctx.effect(...)`.
- **Reconnect discipline**: Reconnects with exponential jitter (or server `retryAfterMs`) using a fresh ticket when `retryable: true`; stops permanently on fatal errors (`401`, `403`, `409` `StreamConsumerOccupied`).

## Installation / 安装

Requirements: Node.js `>=22.19.0`.

```bash
npm install dsh-wechat-webot
```

Add `dsh-wechat-webot` to your DeepSeek Harness profile bundle list, or load its `cordis.patch.yml`.

## Quick Configuration / 快速配置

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

## Development / 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
```

See [docs/guide.md](./docs/guide.md) for the complete setup guide, Cloud & Local modes, DM/Group rules, media helpers, and troubleshooting (`401`/`403`/`409`/`UNKNOWN`).

## 中文说明

1. 通过 `POST {baseUrl}/stream/v1/devices/{deviceId}/accounts/{accountId}/connections/open` 换取一次性 ticket，再以子协议 `webot.stream.v1` 和请求头 `X-Webot-Stream-Ticket` 建立 WebSocket 连接。
2. 收到入站消息后先按 `eventId`/`serverId` 去重，并按 `groupRequireMention` 过滤 `@chatroom` 群聊消息，投递到 `ctx.agents`（`followup` 或 `steer`）完成后再回发 `ack`。
3. 监听 `session/event` 中的 `assistant/message` 事件并回发微信文本；遇到 `QUEUED`/`MAY_HAVE_SENT`/`UNKNOWN` 时复用**同一个 `operationId`** 轮询 `readTextOperationOnDevice`，避免重复发送。
4. 可重连断开（`retryable: true`）会重新执行 Step 1 换取新 ticket 并退避重连；遇到 `401`/`403`/`409`（`StreamConsumerOccupied`）等不可重连错误会立即停止重连并上报致命错误。

完整说明请参阅 [docs/guide.md](./docs/guide.md)。

## License

MIT © 2026 Dalven Istari
