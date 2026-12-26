export type DeliveryMode = 'followup' | 'steer'

export interface ClientMeta {
  name: string
  version: string
}

export interface OpenConnectionRequest {
  consumerId: string
  subscriptions: string[]
  clientMeta: ClientMeta
}

export interface OpenConnectionResponse {
  endpoint: string
  ticket: string
  ticketId: string
  expiresIn: number
  heartbeatSeconds: number
  protocol: 'webot.stream.v1'
}

export interface HelloFrame {
  version: 1
  type: 'hello'
  connectionId: string
  deviceId: string
  accountId: string
  consumerId: string
  cursor: string | number
  headCursor: string | number
  heartbeatSeconds: number
  maxInFlightEvents: number
  maxFrameBytes: number
}

export interface RawSyncEvent {
  eventId?: string
  id?: string
  serverId?: string
  msgId?: string | number
  type?: string
  kind?: string
  peer?: string
  roomId?: string
  chatRoomId?: string
  fromUser?: string
  sender?: string
  senderId?: string
  senderName?: string
  toUser?: string
  isSelf?: boolean
  fromSelf?: boolean
  direction?: 'in' | 'out' | 'inbound' | 'outbound'
  text?: string
  content?: string
  body?: string
  mentions?: string[]
  mentionedIds?: string[]
  atMe?: boolean
  timestamp?: number | string
  mediaType?: 'text' | 'image' | 'voice' | 'video' | 'file' | string
  fileName?: string
  [key: string]: unknown
}

export interface EventFrame {
  version: 1
  type: 'event'
  connectionId: string
  deliveryId: string
  cursor: string | number
  streamKind: 'SYNC_EVENTS'
  events: RawSyncEvent[]
}

export interface AckedFrame {
  version: 1
  type: 'acked'
  connectionId: string
  deliveryId: string
  cursor: string | number
}

export interface ServerHeartbeatFrame {
  version: 1
  type: 'ping' | 'pong'
  connectionId: string
  timestamp: number | string
}

export interface ResponseHeaders {
  contentType?: string
  etag?: string
  xRequestId?: string
  location?: string
}

export interface ResponseFrame {
  version: 1
  type: 'response'
  requestId: string
  operationId: string
  status: number
  headers: ResponseHeaders
  body?: unknown
  bodyBase64?: string
}

export interface ErrorFrame {
  version: 1
  type: 'error'
  code: string
  status: number
  title: string
  retryable: boolean
  requestId?: string
  detail?: string
}

export interface CloseFrame {
  version: 1
  type: 'close'
  code: number | string
  reason: string
  retryable: boolean
  retryAfterMs?: number
}

export type ServerFrame =
  | HelloFrame
  | EventFrame
  | AckedFrame
  | ServerHeartbeatFrame
  | ResponseFrame
  | ErrorFrame
  | CloseFrame

export interface ClientAckFrame {
  version: 1
  type: 'ack'
  connectionId: string
  deliveryId: string
  cursor: string | number
}

export interface ClientHeartbeatFrame {
  version: 1
  type: 'ping' | 'pong'
  connectionId: string
  timestamp: number | string
}

export interface ClientRequestHeaders {
  contentType?: string
  ifMatch?: string
}

export interface ClientRequestFrame {
  version: 1
  type: 'request'
  requestId: string
  operationId: string
  path: Record<string, string>
  query: Record<string, string>
  headers: ClientRequestHeaders
  body?: unknown
  bodyBase64?: string
}

export type ClientFrame = ClientAckFrame | ClientHeartbeatFrame | ClientRequestFrame

export type OutboundOperationState =
  | 'QUEUED'
  | 'MAY_HAVE_SENT'
  | 'UNKNOWN'
  | 'SENT'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'CANCELLED'
  | string

export interface OutboundOperationResult {
  operationId: string
  state: OutboundOperationState
  status: number
  body: unknown
  attempts: number
}

export interface NormalizedInboundMessage {
  eventId: string
  serverId?: string
  peer: string
  sender: string
  senderName?: string
  isGroup: boolean
  text: string
  rawText: string
  mentions: string[]
  atMe: boolean
  mediaType: string
  fileName?: string
  timestamp: number
  raw: RawSyncEvent
}

export interface SelfProfile {
  accountId?: string
  wxid?: string
  nickName?: string
  nickname?: string
  alias?: string
  displayName?: string
  [key: string]: unknown
}

export interface FileAssetChunkResult {
  revision: string | number
  offset?: number
  [key: string]: unknown
}

export interface TextContentBlock {
  readonly type: 'text'
  readonly text: string
}

export interface CordisUserMessage {
  readonly id: string
  readonly role: 'user'
  readonly content: readonly TextContentBlock[]
  readonly source: { readonly kind: 'user' }
}

export interface CordisAssistantMessage {
  readonly id: string
  readonly role: 'assistant'
  readonly content: readonly (TextContentBlock | { readonly type: string; readonly [key: string]: unknown })[]
  readonly source?: unknown
}

export interface CordisSession {
  readonly id: string
}

export interface CordisSessionEvent {
  readonly type: string
  readonly data?: {
    readonly message?: CordisAssistantMessage
    readonly interrupted?: true
    readonly [key: string]: unknown
  }
}

export interface CordisAgent {
  readonly id: string
  readonly session?: CordisSession
  followup(message: CordisUserMessage): void
  steer(message: CordisUserMessage): void
}

export interface CordisAgentHandle {
  readonly agent: CordisAgent
  dispose(): Promise<void>
}

export interface CordisAgentRegistry {
  get(id: string): CordisAgent | undefined
  create(options: {
    readonly sessionId: string
    readonly meta?: { readonly cwd?: string }
  }): Promise<CordisAgentHandle>
}

export interface CordisSessionStore {
  get?(id: string): CordisSession | undefined
}

export interface CordisLogger {
  debug?(...args: unknown[]): void
  info(...args: unknown[]): void
  warn(...args: unknown[]): void
  error(...args: unknown[]): void
}

export type EffectDisposer = () => void | Promise<void>
export type EffectCallback = () => EffectDisposer | void | Promise<EffectDisposer | void>

export interface CordisContext {
  readonly agents: CordisAgentRegistry
  readonly sessions: CordisSessionStore
  readonly logger?: CordisLogger
  effect(callback: EffectCallback, label?: string): () => void | Promise<void>
  on(
    event: 'session/event',
    listener: (session: CordisSession, event: CordisSessionEvent) => void | Promise<void>,
  ): () => void
}
