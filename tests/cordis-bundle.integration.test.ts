import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket, WebSocketServer } from 'ws'
import { parse as parseYaml } from 'yaml'
import plugin, {
  apply,
  Config,
  inject,
  name,
  STREAM_PROTOCOL,
  WebotStreamClient,
  type CordisAgent,
  type CordisContext,
  type CordisSession,
  type CordisSessionEvent,
  type CordisUserMessage,
  type EffectDisposer,
  type PluginConfigInput,
} from '../src/index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))
const repoRoot = resolve(__dirname, '..')

interface MockServerOptions {
  openStatus?: number
  openBody?: Record<string, unknown>
  textSendStates?: Array<{ status: number; body: Record<string, unknown> }>
}

interface RecordedRequest {
  requestId: string
  operationId: string
  path: Record<string, string>
  query: Record<string, string>
  headers: Record<string, unknown>
  body?: unknown
  hasBodyBase64: boolean
}

class MockWebotStreamServer {
  readonly server: Server
  readonly wss: WebSocketServer
  baseUrl = ''
  wsEndpoint = ''
  openCalls = 0
  issuedTickets = new Set<string>()
  receivedTickets: string[] = []
  receivedProtocols: string[] = []
  receivedAcks: Array<{ connectionId: string; deliveryId: string; cursor: string | number }> = []
  receivedRequests: RecordedRequest[] = []
  activeSockets = new Set<WebSocket>()
  closeEvents = 0
  private ticketCounter = 0
  private options: MockServerOptions
  private textPollIndex = 0
  private currentTextSendState: { status: number; body: Record<string, unknown> } | null = null

  constructor(options: MockServerOptions = {}) {
    this.options = options
    this.server = createServer((req, res) => this.handleHttp(req, res))
    this.wss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) => (protocols.has(STREAM_PROTOCOL) ? STREAM_PROTOCOL : false),
    })

    this.server.on('upgrade', (req, socket, head) => {
      const ticket = req.headers['x-webot-stream-ticket']
      const proto = req.headers['sec-websocket-protocol']
      if (typeof ticket !== 'string' || !this.issuedTickets.has(ticket)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      this.issuedTickets.delete(ticket)
      this.receivedTickets.push(ticket)
      this.receivedProtocols.push(typeof proto === 'string' ? proto : '')
      this.wss.handleUpgrade(req, socket, head, (ws) => {
        this.activeSockets.add(ws)
        this.attachSocket(ws)
      })
    })
  }

  async start(): Promise<void> {
    await new Promise<void>((resolveStart) => {
      this.server.listen(0, '127.0.0.1', () => resolveStart())
    })
    const addr = this.server.address() as AddressInfo
    this.baseUrl = `http://127.0.0.1:${addr.port}`
    this.wsEndpoint = `ws://127.0.0.1:${addr.port}/stream/v1/connect`
  }

  async stop(): Promise<void> {
    for (const ws of this.activeSockets) {
      ws.terminate()
    }
    this.activeSockets.clear()
    await new Promise<void>((resolveClose) => this.wss.close(() => resolveClose()))
    await new Promise<void>((resolveClose) => this.server.close(() => resolveClose()))
  }

  setOptions(options: MockServerOptions): void {
    this.options = { ...this.options, ...options }
  }

  private handleHttp(req: IncomingMessage, res: ServerResponse): void {
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => chunks.push(c))
    req.on('end', () => {
      this.openCalls += 1
      if (this.options.openStatus && this.options.openStatus >= 400) {
        res.writeHead(this.options.openStatus, { 'Content-Type': 'application/json' })
        res.end(
          JSON.stringify(
            this.options.openBody ?? {
              code: 'StreamConsumerOccupied',
              title: 'Consumer already connected',
              retryable: false,
            },
          ),
        )
        return
      }
      expect(req.method).toBe('POST')
      expect(req.url).toContain('/stream/v1/devices/')
      expect(req.url).toContain('/connections/open')
      expect(req.headers.authorization).toMatch(/^Bearer /)

      this.ticketCounter += 1
      const ticket = `ticket_${this.ticketCounter}_${Date.now()}`
      this.issuedTickets.add(ticket)

      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          endpoint: this.wsEndpoint,
          ticket,
          ticketId: `tid_${this.ticketCounter}`,
          expiresIn: 60,
          heartbeatSeconds: 20,
          protocol: STREAM_PROTOCOL,
        }),
      )
    })
  }

  private attachSocket(ws: WebSocket): void {
    const connectionId = `conn_${this.ticketCounter}`
    ws.send(
      JSON.stringify({
        version: 1,
        type: 'hello',
        connectionId,
        deviceId: 'dev_test',
        accountId: 'wxid_bot',
        consumerId: 'dsh_consumer_test_01',
        cursor: 0,
        headCursor: 0,
        heartbeatSeconds: 20,
        maxInFlightEvents: 16,
        maxFrameBytes: 1_048_576,
      }),
    )

    ws.on('message', (data) => {
      const msg = JSON.parse(data.toString('utf8')) as Record<string, unknown>
      if (msg.type === 'ping') {
        expect(Object.keys(msg).sort()).toEqual(['connectionId', 'timestamp', 'type', 'version'])
        ws.send(
          JSON.stringify({
            version: 1,
            type: 'pong',
            connectionId: msg.connectionId,
            timestamp: msg.timestamp,
          }),
        )
        return
      }
      if (msg.type === 'ack') {
        expect(Object.keys(msg).sort()).toEqual([
          'connectionId',
          'cursor',
          'deliveryId',
          'type',
          'version',
        ])
        this.receivedAcks.push({
          connectionId: String(msg.connectionId),
          deliveryId: String(msg.deliveryId),
          cursor: msg.cursor as string | number,
        })
        ws.send(
          JSON.stringify({
            version: 1,
            type: 'acked',
            connectionId: msg.connectionId,
            deliveryId: msg.deliveryId,
            cursor: msg.cursor,
          }),
        )
        return
      }
      if (msg.type === 'request') {
        const rec: RecordedRequest = {
          requestId: String(msg.requestId),
          operationId: String(msg.operationId),
          path: (msg.path ?? {}) as Record<string, string>,
          query: (msg.query ?? {}) as Record<string, string>,
          headers: (msg.headers ?? {}) as Record<string, unknown>,
          body: msg.body,
          hasBodyBase64: Object.prototype.hasOwnProperty.call(msg, 'bodyBase64'),
        }
        this.receivedRequests.push(rec)
        this.handleRpc(ws, rec)
      }
    })

    ws.on('close', () => {
      this.closeEvents += 1
      this.activeSockets.delete(ws)
    })
  }

  private handleRpc(ws: WebSocket, req: RecordedRequest): void {
    const reply = (status: number, body?: unknown, bodyBase64?: string) => {
      ws.send(
        JSON.stringify({
          version: 1,
          type: 'response',
          requestId: req.requestId,
          operationId: req.operationId,
          status,
          headers: { contentType: 'application/json' },
          ...(body !== undefined ? { body } : {}),
          ...(bodyBase64 !== undefined ? { bodyBase64 } : {}),
        }),
      )
    }

    switch (req.operationId) {
      case 'readWechatSelfProfileOnDevice':
        reply(200, { accountId: 'wxid_bot', nickName: 'BotHelper', alias: 'helper_bot' })
        break
      case 'sendTextOnceOnDevice': {
        const body = req.body as Record<string, unknown>
        const states = this.options.textSendStates
        if (states && states.length > 0) {
          const first = states[0]!
          this.textPollIndex = 1
          this.currentTextSendState = first
          reply(first.status, { ...first.body, operationId: body.operationId })
        } else {
          reply(200, { operationId: body.operationId, state: 'SENT' })
        }
        break
      }
      case 'readTextOperationOnDevice': {
        const states = this.options.textSendStates
        const opId = req.path.operationId
        if (states && this.textPollIndex < states.length) {
          const next = states[this.textPollIndex]!
          this.textPollIndex += 1
          this.currentTextSendState = next
          reply(next.status, { ...next.body, operationId: opId })
        } else {
          reply(200, { operationId: opId, state: 'SENT' })
        }
        break
      }
      case 'uploadImageAssetOnDevice':
        reply(200, { ok: true })
        break
      case 'sendImageOnDevice': {
        const body = req.body as Record<string, unknown>
        reply(202, { operationId: body.operationId, state: 'QUEUED' })
        break
      }
      case 'readImageOperationOnDevice':
        reply(200, { operationId: req.path.operationId, state: 'SENT' })
        break
      case 'beginFileAssetOnDevice':
        reply(200, { revision: 1 })
        break
      case 'appendFileAssetChunkOnDevice':
        reply(200, { revision: 2 })
        break
      case 'completeFileAssetOnDevice':
        reply(200, { completed: true })
        break
      case 'sendFileOnDevice': {
        const body = req.body as Record<string, unknown>
        reply(200, { operationId: body.operationId, state: 'SENT' })
        break
      }
      case 'downloadChatImageFileOnDevice':
      case 'downloadChatVoiceFileOnDevice':
      case 'downloadChatVideoFileOnDevice':
      case 'downloadChatFileFileOnDevice':
        reply(200, undefined, Buffer.from(`media:${req.path.serverId}`).toString('base64'))
        break
      case 'querySavedConversationsOnDevice':
      case 'querySavedContactsOnDevice':
      case 'querySavedChatRoomsOnDevice':
      case 'querySavedChatRoomMembersOnDevice':
        reply(200, { items: [], op: req.operationId, groupId: req.path.groupId })
        break
      default:
        reply(404, { error: 'Unknown operation' })
    }
    void this.currentTextSendState
  }

  sendEvent(deliveryId: string, cursor: number, events: unknown[]): void {
    const ws = [...this.activeSockets][0]
    if (!ws) throw new Error('No active socket on mock server')
    ws.send(
      JSON.stringify({
        version: 1,
        type: 'event',
        connectionId: `conn_${this.ticketCounter}`,
        deliveryId,
        cursor,
        streamKind: 'SYNC_EVENTS',
        events,
      }),
    )
  }

  sendClose(code: number, reason: string, retryable: boolean, retryAfterMs?: number): void {
    const ws = [...this.activeSockets][0]
    if (!ws) throw new Error('No active socket on mock server')
    ws.send(
      JSON.stringify({
        version: 1,
        type: 'close',
        code,
        reason,
        retryable,
        ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      }),
    )
  }
}

interface MockCordisHarness {
  ctx: CordisContext
  followups: Array<{ sessionId: string; message: CordisUserMessage }>
  steers: Array<{ sessionId: string; message: CordisUserMessage }>
  disposedAgents: string[]
  emitSessionEvent(session: CordisSession, event: CordisSessionEvent): void
  disposeAll(): Promise<void>
}

function createMockCordisContext(): MockCordisHarness {
  const agents = new Map<string, CordisAgent>()
  const followups: Array<{ sessionId: string; message: CordisUserMessage }> = []
  const steers: Array<{ sessionId: string; message: CordisUserMessage }> = []
  const disposedAgents: string[] = []
  const listeners = new Set<(session: CordisSession, event: CordisSessionEvent) => void | Promise<void>>()
  const disposers: EffectDisposer[] = []

  const ctx: CordisContext = {
    agents: {
      get: (id) => agents.get(id),
      create: async ({ sessionId }) => {
        const agent: CordisAgent = {
          id: sessionId,
          session: { id: sessionId },
          followup: (message) => {
            followups.push({ sessionId, message })
          },
          steer: (message) => {
            steers.push({ sessionId, message })
          },
        }
        agents.set(sessionId, agent)
        return {
          agent,
          dispose: async () => {
            agents.delete(sessionId)
            disposedAgents.push(sessionId)
          },
        }
      },
    },
    sessions: {
      get: (id) => (agents.has(id) ? { id } : undefined),
    },
    effect: (callback) => {
      let inner: EffectDisposer | void | undefined
      const result = callback()
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        void (result as Promise<EffectDisposer | void>).then((d) => {
          inner = d
        })
      } else {
        inner = result as EffectDisposer | void
      }
      const runDispose: EffectDisposer = async () => {
        if (typeof inner === 'function') {
          await inner()
        }
      }
      disposers.push(runDispose)
      return runDispose
    },
    on: (event, listener) => {
      if (event === 'session/event') {
        listeners.add(listener)
        return () => {
          listeners.delete(listener)
        }
      }
      return () => {}
    },
  }

  return {
    ctx,
    followups,
    steers,
    disposedAgents,
    emitSessionEvent: (session, event) => {
      for (const listener of listeners) {
        void listener(session, event)
      }
    },
    disposeAll: async () => {
      for (const dispose of disposers.reverse()) {
        await dispose()
      }
    },
  }
}

async function waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now()
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(`waitFor timed out after ${timeoutMs}ms`)
    }
    await new Promise((r) => setTimeout(r, 20))
  }
}

describe('dsh-wechat-webot Cordis Bundle integration', () => {
  const servers: MockWebotStreamServer[] = []
  const harnesses: MockCordisHarness[] = []

  afterEach(async () => {
    while (harnesses.length > 0) {
      await harnesses.pop()!.disposeAll()
    }
    while (servers.length > 0) {
      await servers.pop()!.stop()
    }
  })

  it('exposes valid package.json dsh manifest and cordis.patch.yml bundle patch', () => {
    const pkg = JSON.parse(readFileSync(resolve(repoRoot, 'package.json'), 'utf8')) as {
      type: string
      main: string
      types: string
      engines: { node: string }
      dsh: { manifestVersion: number; bundle: { patch: string } }
    }
    expect(pkg.type).toBe('module')
    expect(pkg.main).toBe('./dist/index.js')
    expect(pkg.types).toBe('./dist/index.d.ts')
    expect(pkg.engines.node).toBe('>=22.19.0')
    expect(pkg.dsh.manifestVersion).toBe(1)
    expect(pkg.dsh.bundle.patch).toBe('./cordis.patch.yml')

    const patchRaw = readFileSync(resolve(repoRoot, 'cordis.patch.yml'), 'utf8')
    const jsTag = {
      tag: 'tag:yaml.org,2002:js',
      identify: (value: unknown) => typeof value === 'string',
      resolve: (str: string) => ({ __js: str }),
    }
    const parsed = parseYaml(patchRaw, { customTags: [jsTag] }) as Array<{
      insert: Array<{ id: string; name: string; inject: string[]; config: Record<string, unknown> }>
    }>
    expect(Array.isArray(parsed)).toBe(true)
    const entry = parsed[0]?.insert?.[0]
    expect(entry?.name).toBe('dsh-wechat-webot')
    expect(entry?.inject).toEqual(['agents', 'sessions'])
    expect(Object.keys(entry?.config ?? {})).toEqual(
      expect.arrayContaining([
        'baseUrl',
        'apiKey',
        'deviceId',
        'accountId',
        'consumerId',
        'subscriptions',
        'groupRequireMention',
        'deliveryMode',
        'heartbeatFallbackMs',
        'pollIntervalMs',
        'pollMaxAttempts',
        'reconnectMinMs',
        'reconnectMaxMs',
      ]),
    )

    expect(name).toBe('dsh-wechat-webot')
    expect(inject).toEqual(['agents', 'sessions'])
    expect(plugin.name).toBe(name)
    expect(Config.type).toBe('object')
    expect(Config.dict.consumerId?.required).toBe(true)
  })

  it('routes inbound DM and @chatroom @mention (followup), acks after handoff, and sends reply with UNKNOWN polling', async () => {
    const server = new MockWebotStreamServer({
      textSendStates: [
        { status: 202, body: { state: 'QUEUED' } },
        { status: 202, body: { state: 'UNKNOWN' } },
        { status: 200, body: { state: 'SENT' } },
      ],
    })
    servers.push(server)
    await server.start()

    const harness = createMockCordisContext()
    harnesses.push(harness)

    const config: PluginConfigInput = {
      baseUrl: server.baseUrl,
      apiKey: 'sk_public_test_key',
      deviceId: 'dev_test',
      accountId: 'wxid_bot',
      consumerId: 'dsh_consumer_test_01',
      deliveryMode: 'followup',
      groupRequireMention: true,
      pollIntervalMs: 15,
      pollMaxAttempts: 10,
      reconnectMinMs: 25,
      reconnectMaxMs: 100,
    }

    apply(harness.ctx, config)

    await waitFor(() =>
      server.receivedRequests.some((r) => r.operationId === 'readWechatSelfProfileOnDevice'),
    )
    expect(server.receivedProtocols).toEqual([STREAM_PROTOCOL])
    expect(server.receivedTickets.length).toBe(1)

    // DM message + duplicate event + unmentioned group message + @mentioned group message
    server.sendEvent('deliv_1', 1, [
      { eventId: 'evt_dm_1', serverId: 'srv_dm_1', peer: 'wxid_alice', sender: 'wxid_alice', text: 'Hello DM' },
      { eventId: 'evt_dm_1', serverId: 'srv_dm_1', peer: 'wxid_alice', sender: 'wxid_alice', text: 'Hello DM dup' },
      { eventId: 'evt_grp_skip', serverId: 'srv_grp_skip', peer: '12345@chatroom', sender: 'wxid_bob', text: 'no mention' },
      {
        eventId: 'evt_grp_ok',
        serverId: 'srv_grp_ok',
        peer: '12345@chatroom',
        sender: 'wxid_bob',
        text: '@BotHelper summarize this',
        mentions: ['wxid_bot'],
      },
    ])

    await waitFor(() => harness.followups.length === 2 && server.receivedAcks.length === 1)
    expect(harness.followups[0]?.message.content[0]?.text).toBe('Hello DM')
    expect(harness.followups[1]?.sessionId).toContain('12345@chatroom')
    expect(harness.followups[1]?.message.content[0]?.text).toBe('summarize this')
    expect(server.receivedAcks[0]).toEqual({
      connectionId: 'conn_1',
      deliveryId: 'deliv_1',
      cursor: 1,
    })

    // Emit assistant/message for the DM session and verify UNKNOWN polling keeps SAME operationId
    const dmSessionId = harness.followups[0]!.sessionId
    harness.emitSessionEvent(
      { id: dmSessionId },
      {
        type: 'assistant/message',
        data: {
          message: {
            id: 'asst_1',
            role: 'assistant',
            content: [{ type: 'text', text: 'Reply from DSH!' }],
          },
        },
      },
    )

    await waitFor(
      () => server.receivedRequests.filter((r) => r.operationId === 'readTextOperationOnDevice').length === 2,
    )
    const sendReq = server.receivedRequests.find((r) => r.operationId === 'sendTextOnceOnDevice')!
    const pollReqs = server.receivedRequests.filter((r) => r.operationId === 'readTextOperationOnDevice')
    expect(sendReq.hasBodyBase64).toBe(false)
    const sentOpId = (sendReq.body as { operationId: string; peer: string; text: string }).operationId
    expect(sentOpId).toBeTruthy()
    expect((sendReq.body as { text: string }).text).toBe('Reply from DSH!')
    expect(pollReqs.length).toBe(2)
    for (const poll of pollReqs) {
      expect(poll.path.operationId).toBe(sentOpId)
      expect(poll.hasBodyBase64).toBe(false)
    }

    // Teardown via ctx.effect closes WS cleanly and disposes owned agents
    await harness.disposeAll()
    await waitFor(() => server.closeEvents >= 1)
    expect(harness.disposedAgents.length).toBe(2)
  })

  it('supports steer delivery mode when configured', async () => {
    const server = new MockWebotStreamServer()
    servers.push(server)
    await server.start()

    const harness = createMockCordisContext()
    harnesses.push(harness)

    apply(harness.ctx, {
      baseUrl: server.baseUrl,
      apiKey: 'sk_public_steer',
      deviceId: 'dev_test',
      accountId: 'wxid_bot',
      consumerId: 'dsh_consumer_steer_01',
      deliveryMode: 'steer',
      reconnectMinMs: 25,
      reconnectMaxMs: 100,
    })

    await waitFor(() => server.activeSockets.size === 1)
    server.sendEvent('deliv_steer', 2, [
      { eventId: 'evt_steer_1', serverId: 'srv_steer_1', peer: 'wxid_carol', sender: 'wxid_carol', text: 'Switch task' },
    ])

    await waitFor(() => harness.steers.length === 1)
    expect(harness.followups.length).toBe(0)
    expect(harness.steers[0]?.message.content[0]?.text).toBe('Switch task')
  })

  it('reconnects with a fresh ticket on retryable close and stops permanently on 409', async () => {
    const server = new MockWebotStreamServer()
    servers.push(server)
    await server.start()

    const client = new WebotStreamClient({
      config: Config.parse({
        baseUrl: server.baseUrl,
        apiKey: 'sk_public_reconn',
        deviceId: 'dev_test',
        accountId: 'wxid_bot',
        consumerId: 'dsh_consumer_reconn01',
        reconnectMinMs: 20,
        reconnectMaxMs: 60,
        pollIntervalMs: 10,
      }),
    })

    await client.start()
    expect(server.openCalls).toBe(1)

    // Media upload/download and list RPC sanity check on active connection
    const fileBuf = Buffer.from('hello-wechat-webot-file')
    const fileResult = await client.uploadAndSendFile({
      peer: 'wxid_alice',
      fileName: 'note.txt',
      content: fileBuf,
    })
    expect(fileResult.state).toBe('SENT')
    const beginReq = server.receivedRequests.find((r) => r.operationId === 'beginFileAssetOnDevice')!
    expect((beginReq.body as { expectedSha256: string }).expectedSha256).toBe(
      createHash('sha256').update(fileBuf).digest('hex'),
    )
    const imgBuf = await client.downloadChatImage('srv_img_1')
    expect(imgBuf.toString('utf8')).toBe('media:srv_img_1')

    // Trigger retryable close -> must re-run Step 1 for a FRESH ticket
    server.sendClose(4001, 'Temporary restart', true, 15)
    await waitFor(() => server.openCalls === 2 && client.isConnected)
    expect(new Set(server.receivedTickets).size).toBe(2)

    await client.stop()

    // Fatal 409 StreamConsumerOccupied must stop immediately without reconnecting
    server.setOptions({
      openStatus: 409,
      openBody: { code: 'StreamConsumerOccupied', title: 'Already connected', retryable: false },
    })
    const callsBefore = server.openCalls
    let fatalCode = ''
    const fatalClient = new WebotStreamClient({
      config: Config.parse({
        baseUrl: server.baseUrl,
        apiKey: 'sk_public_409',
        deviceId: 'dev_test',
        accountId: 'wxid_bot',
        consumerId: 'dsh_consumer_409_test',
        reconnectMinMs: 20,
        reconnectMaxMs: 40,
      }),
      callbacks: {
        onFatal: (err) => {
          fatalCode = err.code
        },
      },
    })

    await expect(fatalClient.start()).rejects.toThrow(/StreamConsumerOccupied/)
    await new Promise((r) => setTimeout(r, 120))
    expect(fatalCode).toBe('StreamConsumerOccupied')
    expect(server.openCalls).toBe(callsBefore + 1)
    expect(fatalClient.fatal?.retryable).toBe(false)
    await fatalClient.stop()
  })
})
