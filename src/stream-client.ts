import { createHash, randomUUID } from 'node:crypto'
import WebSocket from 'ws'
import { z } from 'zod'
import type { PluginConfig } from './config.js'
import type {
  AckedFrame,
  ClientAckFrame,
  ClientHeartbeatFrame,
  ClientRequestFrame,
  ClientRequestHeaders,
  CloseFrame,
  CordisLogger,
  ErrorFrame,
  EventFrame,
  FileAssetChunkResult,
  HelloFrame,
  OpenConnectionRequest,
  OpenConnectionResponse,
  OutboundOperationResult,
  OutboundOperationState,
  ResponseFrame,
  SelfProfile,
  ServerFrame,
} from './types.js'

export const STREAM_PROTOCOL = 'webot.stream.v1'
export const CLIENT_NAME = 'dsh-wechat-webot'
export const CLIENT_VERSION = '0.1.0'

const PENDING_STATES = new Set<string>(['QUEUED', 'MAY_HAVE_SENT', 'UNKNOWN', 'PENDING', 'IN_PROGRESS'])
const TERMINAL_SUCCESS_STATES = new Set<string>(['SENT', 'SUCCEEDED', 'COMPLETED', 'DELIVERED', 'OK'])
const TERMINAL_FAILURE_STATES = new Set<string>(['FAILED', 'CANCELLED', 'REJECTED', 'ERROR'])

const OpenConnectionResponseSchema = z.object({
  endpoint: z.string().min(1),
  ticket: z.string().min(1),
  ticketId: z.string().min(1),
  expiresIn: z.number().positive(),
  heartbeatSeconds: z.number().positive(),
  protocol: z.literal(STREAM_PROTOCOL),
})

export class WebotStreamError extends Error {
  readonly code: string
  readonly status: number
  readonly retryable: boolean
  readonly detail?: string

  constructor(options: {
    code: string
    message: string
    status?: number
    retryable: boolean
    detail?: string
    cause?: unknown
  }) {
    super(options.message, options.cause !== undefined ? { cause: options.cause } : undefined)
    this.name = 'WebotStreamError'
    this.code = options.code
    this.status = options.status ?? 0
    this.retryable = options.retryable
    this.detail = options.detail
  }
}

export interface StreamClientCallbacks {
  onHello?: (frame: HelloFrame) => void | Promise<void>
  onEvent?: (frame: EventFrame) => void | Promise<void>
  onAcked?: (frame: AckedFrame) => void | Promise<void>
  onFatal?: (error: WebotStreamError) => void
  onError?: (error: WebotStreamError) => void
  onClose?: (info: { code: number | string; reason: string; retryable: boolean }) => void
}

export interface StreamClientOptions {
  config: PluginConfig
  callbacks?: StreamClientCallbacks
  logger?: CordisLogger
  fetchImpl?: typeof fetch
  clientVersion?: string
}

interface PendingRequest {
  requestId: string
  operationId: string
  resolve: (frame: ResponseFrame) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export class WebotStreamClient {
  private readonly config: PluginConfig
  private readonly callbacks: StreamClientCallbacks
  private readonly logger?: CordisLogger
  private readonly fetchImpl: typeof fetch
  private readonly clientVersion: string
  private readonly requestTimeoutMs: number

  private ws: WebSocket | null = null
  private connectionId: string | null = null
  private started = false
  private stopped = false
  private fatalError: WebotStreamError | null = null
  private reconnectAttempt = 0
  private reconnectTimer: NodeJS.Timeout | null = null
  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatCheckTimer: NodeJS.Timeout | null = null
  private lastActivityAt = 0
  private connectedPromise: Promise<void> | null = null
  private resolveConnected: (() => void) | null = null
  private rejectConnected: ((err: Error) => void) | null = null
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private ticketsUsed = 0
  private closeHandledForSocket: WeakSet<WebSocket> = new WeakSet()

  constructor(options: StreamClientOptions) {
    this.config = options.config
    this.callbacks = options.callbacks ?? {}
    this.logger = options.logger
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch
    this.clientVersion = options.clientVersion ?? CLIENT_VERSION
    this.requestTimeoutMs = Math.max(10_000, this.config.heartbeatFallbackMs)
  }

  get activeConnectionId(): string | null {
    return this.connectionId
  }

  get isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN && this.connectionId !== null
  }

  get fatal(): WebotStreamError | null {
    return this.fatalError
  }

  get openedTicketCount(): number {
    return this.ticketsUsed
  }

  async start(): Promise<void> {
    if (this.stopped) {
      throw new WebotStreamError({
        code: 'ClientStopped',
        message: 'WebotStreamClient has already been stopped',
        retryable: false,
      })
    }
    if (this.started && this.isConnected) {
      return
    }
    this.started = true
    this.connectedPromise = new Promise<void>((resolve, reject) => {
      this.resolveConnected = resolve
      this.rejectConnected = reject
    })
    // Avoid unhandled rejection if caller stops before hello completes
    this.connectedPromise.catch(() => {})
    void this.connectOnce()
    await this.connectedPromise
  }

  async stop(): Promise<void> {
    this.stopped = true
    this.clearTimers()
    const stopErr = new WebotStreamError({
      code: 'ClientStopped',
      message: 'WebotStreamClient stopped',
      retryable: false,
    })
    this.rejectAllPending(stopErr)
    if (this.rejectConnected) {
      const reject = this.rejectConnected
      this.resolveConnected = null
      this.rejectConnected = null
      reject(stopErr)
    }

    const socket = this.ws
    this.ws = null
    this.connectionId = null
    if (socket && (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)) {
      this.closeHandledForSocket.add(socket)
      await new Promise<void>((resolve) => {
        const timeout = setTimeout(() => {
          try {
            socket.terminate()
          } catch {
            // ignore
          }
          resolve()
        }, 2_000)
        timeout.unref?.()
        socket.once('close', () => {
          clearTimeout(timeout)
          resolve()
        })
        try {
          socket.close(1000, 'Client shutdown')
        } catch {
          clearTimeout(timeout)
          resolve()
        }
      })
    }
  }

  async openConnectionTicket(): Promise<OpenConnectionResponse> {
    const url =
      `${this.config.baseUrl}/stream/v1/devices/${encodeURIComponent(this.config.deviceId)}` +
      `/accounts/${encodeURIComponent(this.config.accountId)}/connections/open`

    const payload: OpenConnectionRequest = {
      consumerId: this.config.consumerId,
      subscriptions: this.config.subscriptions,
      clientMeta: {
        name: CLIENT_NAME,
        version: this.clientVersion,
      },
    }

    let response: Response
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${this.config.apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(payload),
      })
    } catch (error) {
      throw new WebotStreamError({
        code: 'TicketExchangeNetworkError',
        message: `Failed to reach WeChat WebOT ticket endpoint: ${error instanceof Error ? error.message : String(error)}`,
        retryable: true,
        cause: error,
      })
    }

    if (!response.ok) {
      let bodyText = ''
      let code = `Http${response.status}`
      let title = response.statusText || 'Failed to open stream connection'
      let retryable = response.status >= 500 || response.status === 429
      try {
        bodyText = await response.text()
        if (bodyText) {
          const parsed = JSON.parse(bodyText) as Record<string, unknown>
          if (typeof parsed.code === 'string') code = parsed.code
          if (typeof parsed.title === 'string') title = parsed.title
          if (typeof parsed.message === 'string' && !parsed.title) title = parsed.message
          if (typeof parsed.retryable === 'boolean') retryable = parsed.retryable
        }
      } catch {
        // leave defaults
      }

      if (response.status === 401 || response.status === 403 || response.status === 409) {
        retryable = false
        if (response.status === 409 && code === 'Http409') {
          code = 'StreamConsumerOccupied'
        }
      }

      throw new WebotStreamError({
        code,
        status: response.status,
        message: `${code} (${response.status}): ${title}`,
        retryable,
        detail: bodyText || undefined,
      })
    }

    const json = await response.json()
    const parsed = OpenConnectionResponseSchema.safeParse(json)
    if (!parsed.success) {
      throw new WebotStreamError({
        code: 'InvalidTicketResponse',
        status: response.status,
        message: `Invalid stream ticket response: ${parsed.error.message}`,
        retryable: false,
      })
    }
    this.ticketsUsed += 1
    return parsed.data
  }

  private async connectOnce(): Promise<void> {
    if (this.stopped || this.fatalError) return

    let ticketInfo: OpenConnectionResponse
    try {
      ticketInfo = await this.openConnectionTicket()
    } catch (err) {
      const streamError =
        err instanceof WebotStreamError
          ? err
          : new WebotStreamError({
              code: 'TicketExchangeError',
              message: err instanceof Error ? err.message : String(err),
              retryable: true,
              cause: err,
            })

      if (!streamError.retryable) {
        this.handleFatal(streamError)
        return
      }
      this.callbacks.onError?.(streamError)
      this.scheduleReconnect()
      return
    }

    if (this.stopped) return

    const ws = new WebSocket(ticketInfo.endpoint, STREAM_PROTOCOL, {
      headers: {
        'X-Webot-Stream-Ticket': ticketInfo.ticket,
      },
    })
    this.ws = ws
    this.connectionId = null
    this.lastActivityAt = Date.now()

    ws.on('message', (data) => {
      if (this.stopped || this.ws !== ws) return
      this.lastActivityAt = Date.now()
      const text = typeof data === 'string' ? data : data.toString('utf8')
      let frame: ServerFrame
      try {
        frame = JSON.parse(text) as ServerFrame
      } catch (err) {
        this.logger?.warn('dsh-wechat-webot: failed to parse server frame', err)
        return
      }
      void this.handleServerFrame(ws, frame, ticketInfo.heartbeatSeconds)
    })

    ws.on('error', (err) => {
      if (this.ws !== ws || this.stopped) return
      const streamError = new WebotStreamError({
        code: 'WebSocketError',
        message: err.message,
        retryable: true,
        cause: err,
      })
      this.callbacks.onError?.(streamError)
      this.logger?.warn('dsh-wechat-webot: websocket error', err.message)
    })

    ws.on('close', (code, reasonBuffer) => {
      if (this.closeHandledForSocket.has(ws) || this.stopped) return
      this.closeHandledForSocket.add(ws)
      const reason = reasonBuffer.toString('utf8')
      if (this.ws === ws) {
        this.ws = null
        this.connectionId = null
        this.clearHeartbeatTimers()
        this.rejectAllPending(
          new WebotStreamError({
            code: 'ConnectionClosed',
            status: code,
            message: `Stream closed (${code}): ${reason || 'connection dropped'}`,
            retryable: !this.fatalError,
          }),
        )
      }
      if (!this.fatalError) {
        this.callbacks.onClose?.({ code, reason, retryable: true })
        this.scheduleReconnect()
      }
    })
  }

  private async handleServerFrame(
    ws: WebSocket,
    frame: ServerFrame,
    ticketHeartbeatSeconds: number,
  ): Promise<void> {
    switch (frame.type) {
      case 'hello': {
        this.connectionId = frame.connectionId
        this.reconnectAttempt = 0
        const hbSeconds = frame.heartbeatSeconds > 0 ? frame.heartbeatSeconds : ticketHeartbeatSeconds
        this.startHeartbeats(ws, hbSeconds)
        try {
          await this.callbacks.onHello?.(frame)
        } catch (err) {
          this.logger?.warn('dsh-wechat-webot: onHello handler failed', err)
        }
        if (this.resolveConnected) {
          const resolve = this.resolveConnected
          this.resolveConnected = null
          this.rejectConnected = null
          resolve()
        }
        break
      }

      case 'ping': {
        const pong: ClientHeartbeatFrame = {
          version: 1,
          type: 'pong',
          connectionId: frame.connectionId,
          timestamp: frame.timestamp,
        }
        this.sendRawFrame(ws, pong)
        break
      }

      case 'pong': {
        this.lastActivityAt = Date.now()
        break
      }

      case 'event': {
        try {
          await this.callbacks.onEvent?.(frame)
        } catch (err) {
          this.logger?.error('dsh-wechat-webot: event handler failed before ack', err)
          return
        }
        // Only send ack AFTER durable handoff completes.
        if (!this.stopped && this.ws === ws && ws.readyState === WebSocket.OPEN) {
          const ack: ClientAckFrame = {
            version: 1,
            type: 'ack',
            connectionId: frame.connectionId,
            deliveryId: frame.deliveryId,
            cursor: frame.cursor,
          }
          this.sendRawFrame(ws, ack)
        }
        break
      }

      case 'acked': {
        try {
          await this.callbacks.onAcked?.(frame)
        } catch (err) {
          this.logger?.warn('dsh-wechat-webot: onAcked handler failed', err)
        }
        break
      }

      case 'response': {
        const pending = this.pendingRequests.get(frame.requestId)
        if (!pending) return
        clearTimeout(pending.timer)
        this.pendingRequests.delete(frame.requestId)
        pending.resolve(frame)
        break
      }

      case 'error': {
        const streamError = new WebotStreamError({
          code: frame.code,
          status: frame.status,
          message: `${frame.code} (${frame.status}): ${frame.title}`,
          retryable: frame.retryable,
          detail: frame.detail,
        })
        if (frame.requestId) {
          const pending = this.pendingRequests.get(frame.requestId)
          if (pending) {
            clearTimeout(pending.timer)
            this.pendingRequests.delete(frame.requestId)
            pending.reject(streamError)
            return
          }
        }
        if (!frame.retryable) {
          this.handleFatal(streamError)
          this.closeSocketNoReconnect(ws, 1008, frame.code)
        } else {
          this.callbacks.onError?.(streamError)
        }
        break
      }

      case 'close': {
        this.closeHandledForSocket.add(ws)
        this.clearHeartbeatTimers()
        if (this.ws === ws) {
          this.ws = null
          this.connectionId = null
        }
        const closeError = new WebotStreamError({
          code: typeof frame.code === 'string' ? frame.code : `Close${frame.code}`,
          status: typeof frame.code === 'number' ? frame.code : 0,
          message: frame.reason || `Stream closed (${frame.code})`,
          retryable: frame.retryable,
        })
        this.rejectAllPending(closeError)
        this.callbacks.onClose?.({
          code: frame.code,
          reason: frame.reason,
          retryable: frame.retryable,
        })
        try {
          ws.close()
        } catch {
          // ignore
        }
        if (!frame.retryable) {
          this.handleFatal(closeError)
        } else {
          this.scheduleReconnect(frame.retryAfterMs)
        }
        break
      }
    }
  }

  private handleFatal(error: WebotStreamError): void {
    this.fatalError = error
    this.clearTimers()
    this.rejectAllPending(error)
    if (this.rejectConnected) {
      const reject = this.rejectConnected
      this.resolveConnected = null
      this.rejectConnected = null
      reject(error)
    }
    this.callbacks.onFatal?.(error)
  }

  private closeSocketNoReconnect(ws: WebSocket, code: number, reason: string): void {
    this.closeHandledForSocket.add(ws)
    if (this.ws === ws) {
      this.ws = null
      this.connectionId = null
    }
    try {
      ws.close(code, reason)
    } catch {
      // ignore
    }
  }

  private startHeartbeats(ws: WebSocket, heartbeatSeconds: number): void {
    this.clearHeartbeatTimers()
    const intervalMs = Math.max(1_000, heartbeatSeconds * 1_000)
    this.heartbeatTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws || !this.connectionId || ws.readyState !== WebSocket.OPEN) {
        return
      }
      const ping: ClientHeartbeatFrame = {
        version: 1,
        type: 'ping',
        connectionId: this.connectionId,
        timestamp: Date.now(),
      }
      this.sendRawFrame(ws, ping)
    }, intervalMs)
    this.heartbeatTimer.unref?.()

    const checkEveryMs = Math.max(500, Math.min(intervalMs, this.config.heartbeatFallbackMs / 2))
    this.heartbeatCheckTimer = setInterval(() => {
      if (this.stopped || this.ws !== ws) return
      if (Date.now() - this.lastActivityAt > this.config.heartbeatFallbackMs) {
        this.logger?.warn('dsh-wechat-webot: heartbeat fallback timeout exceeded, reconnecting')
        try {
          ws.terminate()
        } catch {
          // ignore
        }
      }
    }, checkEveryMs)
    this.heartbeatCheckTimer.unref?.()
  }

  private scheduleReconnect(retryAfterMs?: number): void {
    if (this.stopped || this.fatalError || this.reconnectTimer) return
    const delay =
      typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0
        ? retryAfterMs
        : this.computeBackoffMs()
    this.reconnectAttempt += 1
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      if (!this.stopped && !this.fatalError) {
        void this.connectOnce()
      }
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private computeBackoffMs(): number {
    const base = Math.min(
      this.config.reconnectMaxMs,
      this.config.reconnectMinMs * 2 ** this.reconnectAttempt,
    )
    const jitter = base * (0.8 + Math.random() * 0.4)
    return Math.min(this.config.reconnectMaxMs, Math.round(jitter))
  }

  private clearHeartbeatTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer)
      this.heartbeatTimer = null
    }
    if (this.heartbeatCheckTimer) {
      clearInterval(this.heartbeatCheckTimer)
      this.heartbeatCheckTimer = null
    }
  }

  private clearTimers(): void {
    this.clearHeartbeatTimers()
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private rejectAllPending(error: Error): void {
    for (const [requestId, pending] of this.pendingRequests.entries()) {
      clearTimeout(pending.timer)
      this.pendingRequests.delete(requestId)
      pending.reject(error)
    }
  }

  private sendRawFrame(ws: WebSocket, frame: ClientAckFrame | ClientHeartbeatFrame | ClientRequestFrame): void {
    if (ws.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify(frame))
  }

  async sendRequest(params: {
    operationId: string
    path?: Record<string, string>
    query?: Record<string, string>
    headers?: ClientRequestHeaders
    body?: unknown
    bodyBase64?: string
    timeoutMs?: number
  }): Promise<ResponseFrame> {
    const ws = this.ws
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new WebotStreamError({
        code: 'StreamNotConnected',
        message: 'Cannot send RPC request while stream is disconnected',
        retryable: true,
      })
    }

    const requestId = `req_${randomUUID()}`
    const path: Record<string, string> = {
      deviceId: this.config.deviceId,
      accountId: this.config.accountId,
      ...(params.path ?? {}),
    }
    const headers: ClientRequestHeaders = {
      ...(params.body !== undefined ? { contentType: 'application/json' } : {}),
      ...(params.headers ?? {}),
    }

    const frame: ClientRequestFrame = {
      version: 1,
      type: 'request',
      requestId,
      operationId: params.operationId,
      path,
      query: params.query ?? {},
      headers,
    }
    if (params.body !== undefined) {
      frame.body = params.body
    }
    if (params.bodyBase64 !== undefined) {
      frame.bodyBase64 = params.bodyBase64
    }

    const timeoutMs = params.timeoutMs ?? this.requestTimeoutMs
    return new Promise<ResponseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(requestId)
        reject(
          new WebotStreamError({
            code: 'RequestTimeout',
            message: `RPC request ${params.operationId} (${requestId}) timed out after ${timeoutMs}ms`,
            retryable: true,
          }),
        )
      }, timeoutMs)
      timer.unref?.()
      this.pendingRequests.set(requestId, {
        requestId,
        operationId: params.operationId,
        resolve,
        reject,
        timer,
      })
      ws.send(JSON.stringify(frame))
    })
  }

  private async sleep(ms: number): Promise<void> {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, ms)
      t.unref?.()
    })
  }

  private extractOperationState(response: ResponseFrame): OutboundOperationState {
    if (response.body && typeof response.body === 'object') {
      const record = response.body as Record<string, unknown>
      if (typeof record.state === 'string' && record.state.trim()) {
        return record.state.trim().toUpperCase()
      }
      if (typeof record.status === 'string' && record.status.trim()) {
        return record.status.trim().toUpperCase()
      }
    }
    if (response.status === 202) return 'QUEUED'
    if (response.status >= 200 && response.status < 300) return 'SENT'
    return 'FAILED'
  }

  private async sendAndPollOperation(params: {
    sendOperationId: string
    readOperationId: string
    operationId: string
    body: Record<string, unknown>
  }): Promise<OutboundOperationResult> {
    let response = await this.sendRequest({
      operationId: params.sendOperationId,
      body: {
        ...params.body,
        operationId: params.operationId,
      },
    })
    let state = this.extractOperationState(response)
    let attempts = 0

    // Never generate a new operationId on QUEUED / MAY_HAVE_SENT / UNKNOWN!
    while (
      (response.status === 202 || PENDING_STATES.has(state)) &&
      !TERMINAL_SUCCESS_STATES.has(state) &&
      !TERMINAL_FAILURE_STATES.has(state) &&
      attempts < this.config.pollMaxAttempts
    ) {
      if (this.stopped) {
        throw new WebotStreamError({
          code: 'ClientStopped',
          message: `Client stopped while polling ${params.readOperationId} for ${params.operationId}`,
          retryable: false,
        })
      }
      await this.sleep(this.config.pollIntervalMs)
      attempts += 1
      response = await this.sendRequest({
        operationId: params.readOperationId,
        path: {
          deviceId: this.config.deviceId,
          accountId: this.config.accountId,
          operationId: params.operationId,
        },
      })
      state = this.extractOperationState(response)
    }

    return {
      operationId: params.operationId,
      state,
      status: response.status,
      body: response.body,
      attempts,
    }
  }

  async readWechatSelfProfile(): Promise<SelfProfile> {
    const response = await this.sendRequest({
      operationId: 'readWechatSelfProfileOnDevice',
    })
    return (response.body ?? {}) as SelfProfile
  }

  async sendTextOnce(params: {
    peer: string
    text: string
    mentions?: string[]
    operationId?: string
  }): Promise<OutboundOperationResult> {
    const operationId = params.operationId ?? `op_${randomUUID()}`
    const body: Record<string, unknown> = {
      peer: params.peer,
      text: params.text,
    }
    if (params.mentions && params.mentions.length > 0) {
      body.mentions = params.mentions
    }
    return this.sendAndPollOperation({
      sendOperationId: 'sendTextOnceOnDevice',
      readOperationId: 'readTextOperationOnDevice',
      operationId,
      body,
    })
  }

  async uploadImageAsset(mediaId: string, data: string | Buffer): Promise<ResponseFrame> {
    const base64Data = Buffer.isBuffer(data) ? data.toString('base64') : data
    return this.sendRequest({
      operationId: 'uploadImageAssetOnDevice',
      body: {
        mediaId,
        data: base64Data,
      },
    })
  }

  async sendImage(params: {
    mediaId: string
    peer: string
    operationId?: string
  }): Promise<OutboundOperationResult> {
    const operationId = params.operationId ?? `op_${randomUUID()}`
    return this.sendAndPollOperation({
      sendOperationId: 'sendImageOnDevice',
      readOperationId: 'readImageOperationOnDevice',
      operationId,
      body: {
        mediaId: params.mediaId,
        peer: params.peer,
      },
    })
  }

  async beginFileAsset(params: {
    mediaId: string
    fileName: string
    byteLength: number
    expectedSha256: string
  }): Promise<FileAssetChunkResult> {
    const response = await this.sendRequest({
      operationId: 'beginFileAssetOnDevice',
      body: {
        mediaId: params.mediaId,
        fileName: params.fileName,
        byteLength: params.byteLength,
        expectedSha256: params.expectedSha256,
      },
    })
    return (response.body ?? {}) as FileAssetChunkResult
  }

  async appendFileAssetChunk(params: {
    mediaId: string
    offset: number
    revision: string | number
    data: string | Buffer
  }): Promise<FileAssetChunkResult> {
    const base64Data = Buffer.isBuffer(params.data) ? params.data.toString('base64') : params.data
    const response = await this.sendRequest({
      operationId: 'appendFileAssetChunkOnDevice',
      path: {
        deviceId: this.config.deviceId,
        accountId: this.config.accountId,
        mediaId: params.mediaId,
      },
      body: {
        offset: params.offset,
        revision: params.revision,
        data: base64Data,
      },
    })
    return (response.body ?? {}) as FileAssetChunkResult
  }

  async completeFileAsset(params: {
    mediaId: string
    revision: string | number
  }): Promise<ResponseFrame> {
    return this.sendRequest({
      operationId: 'completeFileAssetOnDevice',
      path: {
        deviceId: this.config.deviceId,
        accountId: this.config.accountId,
        mediaId: params.mediaId,
      },
      body: {
        revision: params.revision,
      },
    })
  }

  async sendFile(params: {
    mediaId: string
    peer: string
    operationId?: string
  }): Promise<OutboundOperationResult> {
    const operationId = params.operationId ?? `op_${randomUUID()}`
    return this.sendAndPollOperation({
      sendOperationId: 'sendFileOnDevice',
      readOperationId: 'readFileOperationOnDevice',
      operationId,
      body: {
        mediaId: params.mediaId,
        peer: params.peer,
      },
    })
  }

  async uploadAndSendFile(params: {
    peer: string
    fileName: string
    content: Buffer
    mediaId?: string
    operationId?: string
    chunkSizeBytes?: number
  }): Promise<OutboundOperationResult> {
    const mediaId = params.mediaId ?? `media_${randomUUID()}`
    const chunkSize = params.chunkSizeBytes ?? 64 * 1024
    const expectedSha256 = createHash('sha256').update(params.content).digest('hex')
    let state = await this.beginFileAsset({
      mediaId,
      fileName: params.fileName,
      byteLength: params.content.byteLength,
      expectedSha256,
    })
    let revision = state.revision ?? 0
    for (let offset = 0; offset < params.content.byteLength; offset += chunkSize) {
      const chunk = params.content.subarray(offset, offset + chunkSize)
      state = await this.appendFileAssetChunk({
        mediaId,
        offset,
        revision,
        data: chunk,
      })
      revision = state.revision ?? revision
    }
    await this.completeFileAsset({ mediaId, revision })
    return this.sendFile({
      mediaId,
      peer: params.peer,
      operationId: params.operationId,
    })
  }

  private async downloadMedia(operationId: string, serverId: string): Promise<Buffer> {
    const response = await this.sendRequest({
      operationId,
      path: {
        deviceId: this.config.deviceId,
        accountId: this.config.accountId,
        serverId,
      },
    })
    if (typeof response.bodyBase64 !== 'string') {
      throw new WebotStreamError({
        code: 'MissingMediaPayload',
        status: response.status,
        message: `${operationId} did not return bodyBase64`,
        retryable: false,
      })
    }
    return Buffer.from(response.bodyBase64, 'base64')
  }

  async downloadChatImage(serverId: string): Promise<Buffer> {
    return this.downloadMedia('downloadChatImageFileOnDevice', serverId)
  }

  async downloadChatVoice(serverId: string): Promise<Buffer> {
    return this.downloadMedia('downloadChatVoiceFileOnDevice', serverId)
  }

  async downloadChatVideo(serverId: string): Promise<Buffer> {
    return this.downloadMedia('downloadChatVideoFileOnDevice', serverId)
  }

  async downloadChatFile(serverId: string): Promise<Buffer> {
    return this.downloadMedia('downloadChatFileFileOnDevice', serverId)
  }

  async querySavedConversations(): Promise<unknown> {
    const response = await this.sendRequest({
      operationId: 'querySavedConversationsOnDevice',
    })
    return response.body
  }

  async querySavedContacts(): Promise<unknown> {
    const response = await this.sendRequest({
      operationId: 'querySavedContactsOnDevice',
    })
    return response.body
  }

  async querySavedChatRooms(): Promise<unknown> {
    const response = await this.sendRequest({
      operationId: 'querySavedChatRoomsOnDevice',
    })
    return response.body
  }

  async querySavedChatRoomMembers(groupId: string): Promise<unknown> {
    const response = await this.sendRequest({
      operationId: 'querySavedChatRoomMembersOnDevice',
      path: {
        deviceId: this.config.deviceId,
        accountId: this.config.accountId,
        groupId,
      },
    })
    return response.body
  }
}
