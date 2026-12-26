# dsh-wechat-webot Guide

English | [简体中文](./guide.zh.md) · [Back to README](../README.md)

Complete configuration and operations guide for the standalone **DeepSeek Harness (Cordis Bundle)** WeChat channel plugin.

- Product home: https://wechatwe.bot
- Public API documentation: https://docs.wechatwe.bot

## 1. Prerequisites

- Node.js `>= 22.19.0`
- A DeepSeek Harness profile providing `agents` and `sessions` services
- A WeChat WebOT account, virtual `deviceId`, bound WeChat `accountId`, and API key (`apiKey`) obtained from https://wechatwe.bot (Cloud mode) or the local WeChat WebOT client UI (Local mode)

## 2. Cloud Mode vs. Local Mode

| Mode | `baseUrl` | Notes |
| :--- | :--- | :--- |
| Cloud | `https://api.wechatwe.bot` | Uses your cloud-issued `apiKey`, `deviceId`, and `accountId` over HTTPS/WSS. |
| Local | `http://127.0.0.1:28781` | Connects to the WeChat WebOT local client OpenAPI on loopback. |

Choose a stable, unique `consumerId` per running DeepSeek Harness instance. It must be **16 to 64 characters** matching `^[A-Za-z0-9_-]{16,64}$`.

## 3. Bundle Manifest & Patch

`package.json` exposes the DeepSeek Harness bundle manifest:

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

`cordis.patch.yml` inserts `dsh-wechat-webot` with `inject: [agents, sessions]` and reads all options from environment variables:

| Config Key | Env Variable | Default | Description |
| :--- | :--- | :--- | :--- |
| `baseUrl` | `WEBOT_BASE_URL` | `https://api.wechatwe.bot` | Cloud or local OpenAPI base URL. |
| `apiKey` | `WEBOT_API_KEY` | *(required)* | Bearer API key used for ticket exchange. |
| `deviceId` | `WEBOT_DEVICE_ID` | *(required)* | Virtual device ID. |
| `accountId` | `WEBOT_ACCOUNT_ID` | *(required)* | Bound WeChat account ID. |
| `consumerId` | `WEBOT_CONSUMER_ID` | *(required)* | Unique consumer ID (`^[A-Za-z0-9_-]{16,64}$`). |
| `subscriptions` | `WEBOT_SUBSCRIPTIONS` | `['MESSAGE']` | Comma-separated event subscription names. |
| `groupRequireMention` | `WEBOT_GROUP_REQUIRE_MENTION` | `true` | Require `@mention` in `@chatroom` groups before routing to the agent. |
| `deliveryMode` | `WEBOT_DELIVERY_MODE` | `followup` | `followup` (next turn) or `steer` (nearest step). |
| `heartbeatFallbackMs` | `WEBOT_HEARTBEAT_FALLBACK_MS` | `45000` | Idle timeout before closing and reconnecting a stale socket. |
| `pollIntervalMs` | `WEBOT_POLL_INTERVAL_MS` | `1000` | Delay between `read*OperationOnDevice` polls. |
| `pollMaxAttempts` | `WEBOT_POLL_MAX_ATTEMPTS` | `30` | Maximum poll attempts before returning unresolved state. |
| `reconnectMinMs` | `WEBOT_RECONNECT_MIN_MS` | `1000` | Minimum backoff delay before reconnecting with a fresh ticket. |
| `reconnectMaxMs` | `WEBOT_RECONNECT_MAX_MS` | `30000` | Maximum backoff delay. |

## 4. DM and Group Chat Rules

- **Direct messages (DMs)**: Inbound text messages (not sent by self) are deduplicated by `eventId` and `serverId` and routed to session `wechat:{deviceId}:{accountId}:{peer}`.
- **Group chats (`@chatroom`)**:
  - When `groupRequireMention` is `true` (default), messages are ignored unless the bot is mentioned (`atMe: true`, `mentions` contains self `accountId`/nickname/alias/`botNames`, or text includes `@<name>`).
  - Leading `@botName` prefixes are stripped before handing text to the agent.
  - When `groupRequireMention` is `false`, all non-self group messages are forwarded.
- **Delivery mode**:
  - `followup`: calls `agent.followup(message)` to start/queue an ordinary turn.
  - `steer`: calls `agent.steer(message)` to steer at the nearest step boundary.
- **Acknowledgment ordering**: `ack` is emitted **only after** `ctx.agents` handoff completes successfully.

## 5. Outbound Replies & Media Helpers

`WebotStreamClient` supports the full public `webot.stream.v1` RPC surface:

- Profile & lists: `readWechatSelfProfileOnDevice`, `querySavedConversationsOnDevice`, `querySavedContactsOnDevice`, `querySavedChatRoomsOnDevice`, `querySavedChatRoomMembersOnDevice`
- Text: `sendTextOnceOnDevice` + `readTextOperationOnDevice`
- Images: `uploadImageAssetOnDevice` + `sendImageOnDevice` + `readImageOperationOnDevice`
- Files (chunked with SHA-256 verification): `beginFileAssetOnDevice` -> `appendFileAssetChunkOnDevice` -> `completeFileAssetOnDevice` -> `sendFileOnDevice` + `readFileOperationOnDevice`
- Inbound media downloads (`bodyBase64`): `downloadChatImageFileOnDevice`, `downloadChatVoiceFileOnDevice`, `downloadChatVideoFileOnDevice`, `downloadChatFileFileOnDevice`

## 6. Troubleshooting

### `401 Unauthorized`
- Verify `WEBOT_API_KEY` is valid, active, and not revoked.
- Confirm you are pointing `WEBOT_BASE_URL` at the matching environment (Cloud vs. Local).
- The plugin treats `401` as fatal and stops reconnecting.

### `403 Forbidden`
- The API key does not have permission for the requested `deviceId` or `accountId`.
- Check device/account binding in the dashboard or local client UI.
- The plugin treats `403` as fatal and stops reconnecting.

### `409 StreamConsumerOccupied`
- Another active stream connection is already holding the same `consumerId` (for the same device/account).
- Stop the duplicate instance or assign a distinct `WEBOT_CONSUMER_ID` (matching `^[A-Za-z0-9_-]{16,64}$`).
- The plugin treats `409` as fatal and stops reconnecting so two processes do not kick each other in a loop.

### `UNKNOWN` / `MAY_HAVE_SENT` / `QUEUED` Outbound State
- WeChat delivery confirmation is asynchronous. An `UNKNOWN` or timeout result does **not** mean the message failed to send.
- The plugin automatically polls `readTextOperationOnDevice` (or `readImageOperationOnDevice` / `readFileOperationOnDevice`) using the **exact same `operationId`**.
- **Never** retry by generating a new `operationId` for an unresolved send operation, as that can cause duplicate messages.
- If polling reaches `pollMaxAttempts` while still `UNKNOWN`, inspect the operation status later with the logged `operationId` before deciding to resend.

### Frequent Reconnects
- Check network stability and `heartbeatFallbackMs`.
- Confirm only one process is using your `consumerId`.
- Every reconnect obtains a fresh one-time ticket via Step 1 (`POST .../connections/open`).
