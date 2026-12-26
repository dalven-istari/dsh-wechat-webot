# dsh-wechat-webot

[English](./README.md) | 简体中文

独立第三方 **DeepSeek Harness（Cordis Bundle）** 微信渠道插件，基于公开的 **WeChat WebOT** `webot.stream.v1` 协议连接云端或本机客户端。

- 官网：https://wechatwe.bot
- 文档：https://docs.wechatwe.bot
- 云端接口：`https://api.wechatwe.bot`
- 本机客户端 OpenAPI：`http://127.0.0.1:28781`

## 核心特性

- **两步式 `webot.stream.v1` 协议**：通过 HTTP 换取一次性 ticket（`POST .../connections/open`），再携带子协议 `Sec-WebSocket-Protocol: webot.stream.v1` 与请求头 `X-Webot-Stream-Ticket` 升级 WebSocket 连接。
- **可靠投递**：入站事件按 `eventId`/`serverId` 有界去重，并仅在完成向 `ctx.agents` 的可靠交接后回发 `ack`。
- **安全出站重试**：`sendTextOnceOnDevice`、`sendImageOnDevice` 与 `sendFileOnDevice` 在遇到 `QUEUED`、`MAY_HAVE_SENT` 或 `UNKNOWN` 状态时，始终复用**同一个 `operationId`** 轮询 `read*OperationOnDevice`，绝不在结果不明确时生成新 `operationId`。
- **私聊与 `@chatroom` 群聊路由**：支持可配置的 `groupRequireMention` 提及门控以及 `deliveryMode`（`followup` 或 `steer`）。
- **媒体与通讯录 RPC**：支持图片上传/发送、带 SHA-256 校验的分片文件上传/发送、入站媒体下载（`bodyBase64`），以及个人资料、会话、联系人、群聊与群成员查询。
- **清晰的 Cordis 生命周期**：声明 `inject = ["agents", "sessions"]`，提供兼容 Zod 与 Schemastery 的 `Config`，并通过 `ctx.effect(...)` 统一管理所有监听器、连接与 Agent 句柄。
- **严谨的重连策略**：在 `retryable: true` 时使用指数抖动退避（或服务端返回的 `retryAfterMs`）并重新换取 ticket 建立连接；遇到致命错误（`401`、`403`、`409` `StreamConsumerOccupied`）时永久停止重连。

## 工作原理

1. 通过 `POST {baseUrl}/stream/v1/devices/{deviceId}/accounts/{accountId}/connections/open` 换取一次性 ticket，再以子协议 `webot.stream.v1` 和请求头 `X-Webot-Stream-Ticket` 建立 WebSocket 连接。
2. 收到入站消息后按 `eventId`/`serverId` 去重，对 `@chatroom` 群聊消息执行 `groupRequireMention` 过滤，交接给 `ctx.agents`（`followup` 或 `steer`）完成后再回发 `ack`。
3. 监听 `session/event` 中的 `assistant/message` 事件并回发微信文本；遇到 `QUEUED`、`MAY_HAVE_SENT` 或 `UNKNOWN` 时复用**同一个 `operationId`** 轮询 `readTextOperationOnDevice`，避免重复发送。
4. 可重连断开（`retryable: true`）会重新执行步骤 1 换取新 ticket 并退避重连；遇到 `401`、`403`、`409`（`StreamConsumerOccupied`）等不可重连错误会立即停止重连并上报致命错误。

## 安装

环境要求：Node.js `>=22.19.0`。

```bash
npm install dsh-wechat-webot
```

将 `dsh-wechat-webot` 加入你的 DeepSeek Harness profile bundle 列表，或直接加载其 `cordis.patch.yml`。

## 快速配置

设置 `cordis.patch.yml` 所引用的环境变量：

```bash
export WEBOT_BASE_URL="https://api.wechatwe.bot"   # 本机模式可设为 http://127.0.0.1:28781
export WEBOT_API_KEY="your-public-api-key"
export WEBOT_DEVICE_ID="dev_123456"
export WEBOT_ACCOUNT_ID="wxid_example"
export WEBOT_CONSUMER_ID="dsh-wechat-consumer-01" # 长度 16..64，匹配 ^[A-Za-z0-9_-]{16,64}$
export WEBOT_GROUP_REQUIRE_MENTION="true"
export WEBOT_DELIVERY_MODE="followup"             # followup | steer
```

## 开发与验证

```bash
npm install
npm run typecheck
npm test
npm run build
```

请参阅 [docs/guide.zh.md](./docs/guide.zh.md) 获取完整安装指南、云端与本机模式说明、私聊/群聊规则、媒体辅助方法及故障排查（`401`/`403`/`409`/`UNKNOWN`）。

## 许可证

MIT © 2026 Dalven Istari
