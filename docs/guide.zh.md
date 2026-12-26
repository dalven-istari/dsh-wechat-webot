# dsh-wechat-webot 使用指南

[English](./guide.md) | 简体中文 · [返回 README](../README.zh.md)

独立第三方 **DeepSeek Harness（Cordis Bundle）** 微信渠道插件的完整配置与运维指南。

- 产品官网：https://wechatwe.bot
- 公开 API 文档：https://docs.wechatwe.bot

## 1. 前置条件

- Node.js `>= 22.19.0`
- 提供 `agents` 与 `sessions` 服务的 DeepSeek Harness profile
- 从 https://wechatwe.bot（云端模式）或本机 WeChat WebOT 客户端界面（本机模式）获取的 WeChat WebOT 账号、虚拟 `deviceId`、已绑定微信 `accountId` 及 API 密钥（`apiKey`）

## 2. 云端模式与本机模式

| 模式 | `baseUrl` | 说明 |
| :--- | :--- | :--- |
| 云端 | `https://api.wechatwe.bot` | 通过 HTTPS/WSS 使用云端签发的 `apiKey`、`deviceId` 与 `accountId`。 |
| 本机 | `http://127.0.0.1:28781` | 通过本机回环地址连接 WeChat WebOT 本机客户端 OpenAPI。 |

请为每个运行中的 DeepSeek Harness 实例指定一个稳定且唯一的 `consumerId`，长度须为 **16 至 64 个字符**，并匹配 `^[A-Za-z0-9_-]{16,64}$`。

## 3. Bundle 清单与补丁

`package.json` 暴露了 DeepSeek Harness bundle 清单：

```json
{
  "dsh": {
    "manifestVersion": 1,
    "bundle": {
      "patch": "./cordis.patch.yml"
    }
  }
}
```

`cordis.patch.yml` 会注入 `inject: [agents, sessions]` 并插入 `dsh-wechat-webot`，所有配置项均通过环境变量读取：

| 配置项 | 环境变量 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `baseUrl` | `WEBOT_BASE_URL` | `https://api.wechatwe.bot` | 云端或本机 OpenAPI 基础地址。 |
| `apiKey` | `WEBOT_API_KEY` | *（必填）* | 用于换取连接 ticket 的 Bearer API 密钥。 |
| `deviceId` | `WEBOT_DEVICE_ID` | *（必填）* | 虚拟设备 ID。 |
| `accountId` | `WEBOT_ACCOUNT_ID` | *（必填）* | 已绑定的微信账号 ID。 |
| `consumerId` | `WEBOT_CONSUMER_ID` | *（必填）* | 唯一消费者 ID（`^[A-Za-z0-9_-]{16,64}$`）。 |
| `subscriptions` | `WEBOT_SUBSCRIPTIONS` | `['MESSAGE']` | 逗号分隔的事件订阅名称列表。 |
| `groupRequireMention` | `WEBOT_GROUP_REQUIRE_MENTION` | `true` | 在 `@chatroom` 群聊中是否需要 `@提及` 后才路由给 Agent。 |
| `deliveryMode` | `WEBOT_DELIVERY_MODE` | `followup` | `followup`（下一轮）或 `steer`（最近步骤）。 |
| `heartbeatFallbackMs` | `WEBOT_HEARTBEAT_FALLBACK_MS` | `45000` | 空闲超时毫秒数；超时后关闭并重连失效连接。 |
| `pollIntervalMs` | `WEBOT_POLL_INTERVAL_MS` | `1000` | `read*OperationOnDevice` 轮询间隔（毫秒）。 |
| `pollMaxAttempts` | `WEBOT_POLL_MAX_ATTEMPTS` | `30` | 返回未决状态前的最大轮询次数。 |
| `reconnectMinMs` | `WEBOT_RECONNECT_MIN_MS` | `1000` | 重新换取 ticket 并发起重连的最小退避延迟（毫秒）。 |
| `reconnectMaxMs` | `WEBOT_RECONNECT_MAX_MS` | `30000` | 最大退避延迟（毫秒）。 |

## 4. 私聊与群聊规则

- **私聊（DM）**：非本人发出的入站文本消息会按 `eventId` 和 `serverId` 去重，并路由至会话 `wechat:{deviceId}:{accountId}:{peer}`。
- **群聊（`@chatroom`）**：
  - 当 `groupRequireMention` 为 `true`（默认）时，除非提及机器人（`atMe: true`、`mentions` 包含自身 `accountId`/昵称/别名/`botNames`，或文本包含 `@<名称>`），否则消息会被忽略。
  - 在将文本交给 Agent 之前，会剥离开头的 `@botName` 前缀。
  - 当 `groupRequireMention` 为 `false` 时，所有非本人发出的群消息都会被转发。
- **投递模式**：
  - `followup`：调用 `agent.followup(message)` 启动或排队普通对话轮次。
  - `steer`：调用 `agent.steer(message)` 在最近的步骤边界进行引导。
- **确认顺序**：仅在 `ctx.agents` 交接**成功完成后**才会发出 `ack`。

## 5. 出站回复与媒体辅助方法

`WebotStreamClient` 支持完整的公开 `webot.stream.v1` RPC 接口：

- 个人资料与列表：`readWechatSelfProfileOnDevice`、`querySavedConversationsOnDevice`、`querySavedContactsOnDevice`、`querySavedChatRoomsOnDevice`、`querySavedChatRoomMembersOnDevice`
- 文本：`sendTextOnceOnDevice` + `readTextOperationOnDevice`
- 图片：`uploadImageAssetOnDevice` + `sendImageOnDevice` + `readImageOperationOnDevice`
- 文件（分片并校验 SHA-256）：`beginFileAssetOnDevice` -> `appendFileAssetChunkOnDevice` -> `completeFileAssetOnDevice` -> `sendFileOnDevice` + `readFileOperationOnDevice`
- 入站媒体下载（`bodyBase64`）：`downloadChatImageFileOnDevice`、`downloadChatVoiceFileOnDevice`、`downloadChatVideoFileOnDevice`、`downloadChatFileFileOnDevice`

## 6. 故障排查

### `401 Unauthorized`
- 检查 `WEBOT_API_KEY` 是否有效、处于启用状态且未被吊销。
- 确认 `WEBOT_BASE_URL` 指向匹配的环境（云端或本机）。
- 插件会将 `401` 视为致命错误并停止重连。

### `403 Forbidden`
- 当前 API 密钥无权访问所请求的 `deviceId` 或 `accountId`。
- 请在控制台或本机客户端界面检查设备与账号绑定关系。
- 插件会将 `403` 视为致命错误并停止重连。

### `409 StreamConsumerOccupied`
- 已有另一条活跃流连接占用了相同的 `consumerId`（针对同一设备/账号）。
- 请停止重复实例，或分配不同的 `WEBOT_CONSUMER_ID`（需匹配 `^[A-Za-z0-9_-]{16,64}$`）。
- 插件会将 `409` 视为致命错误并停止重连，以防两个进程循环互踢。

### 出站状态 `UNKNOWN` / `MAY_HAVE_SENT` / `QUEUED`
- 微信消息送达确认是异步的。返回 `UNKNOWN` 或超时**并不意味着**消息发送失败。
- 插件会自动使用**完全相同的 `operationId`** 轮询 `readTextOperationOnDevice`（或 `readImageOperationOnDevice` / `readFileOperationOnDevice`）。
- **切勿**针对尚未确定结果的发送操作生成新的 `operationId` 重试，否则可能导致消息重复发送。
- 若轮询达到 `pollMaxAttempts` 后仍为 `UNKNOWN`，请先使用日志中记录的 `operationId` 稍后查询操作状态，再决定是否重发。

### 频繁重连
- 检查网络稳定性以及 `heartbeatFallbackMs` 配置。
- 确认同一 `consumerId` 仅由一个进程使用。
- 每次重连都会先通过步骤 1（`POST .../connections/open`）重新获取一次性 ticket。
