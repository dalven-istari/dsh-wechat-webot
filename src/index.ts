import { randomUUID } from 'node:crypto'
import { Config, ConfigSchema, type PluginConfig, type PluginConfigInput } from './config.js'
import { BoundedDedupeCache, normalizeSyncEvent, shouldProcessMessage } from './normalize.js'
import {
  CLIENT_NAME,
  CLIENT_VERSION,
  STREAM_PROTOCOL,
  WebotStreamClient,
  WebotStreamError,
} from './stream-client.js'
import type {
  CordisAgent,
  CordisAssistantMessage,
  CordisContext,
  CordisSession,
  CordisSessionEvent,
  CordisUserMessage,
  EventFrame,
  SelfProfile,
} from './types.js'

export const name = 'dsh-wechat-webot'
export const inject = ['agents', 'sessions'] as const

export {
  CLIENT_NAME,
  CLIENT_VERSION,
  Config,
  ConfigSchema,
  STREAM_PROTOCOL,
  WebotStreamClient,
  WebotStreamError,
  BoundedDedupeCache,
  normalizeSyncEvent,
  shouldProcessMessage,
}
export type { PluginConfig, PluginConfigInput }
export type * from './types.js'

export function buildWechatSessionId(config: PluginConfig, peer: string): string {
  return `wechat:${config.deviceId}:${config.accountId}:${peer}`
}

function extractAssistantText(message: CordisAssistantMessage): string {
  if (!Array.isArray(message.content)) return ''
  const parts: string[] = []
  for (const block of message.content) {
    if (block && block.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
      parts.push(block.text)
    }
  }
  return parts.join('\n').trim()
}

export function apply(ctx: CordisContext, rawConfig: PluginConfigInput): void {
  const config = ConfigSchema.parse(rawConfig)
  const dedupe = new BoundedDedupeCache()
  const sentAssistantIds = new BoundedDedupeCache(2048)
  const sessionToPeer = new Map<string, string>()
  const ownedHandles = new Map<string, { dispose(): Promise<void> }>()
  let selfProfile: SelfProfile | undefined
  let disposed = false

  const client = new WebotStreamClient({
    config,
    logger: ctx.logger,
    callbacks: {
      onHello: async () => {
        try {
          selfProfile = await client.readWechatSelfProfile()
        } catch (err) {
          ctx.logger?.warn('dsh-wechat-webot: failed to read self profile on hello', err)
        }
      },
      onEvent: async (frame: EventFrame) => {
        await handleEventFrame(frame)
      },
      onFatal: (error: WebotStreamError) => {
        ctx.logger?.error(`dsh-wechat-webot: fatal stream error (${error.code}): ${error.message}`)
      },
      onError: (error: WebotStreamError) => {
        ctx.logger?.warn(`dsh-wechat-webot: transient stream error (${error.code}): ${error.message}`)
      },
    },
  })

  async function resolveOrCreateAgent(sessionId: string, peer: string): Promise<CordisAgent> {
    sessionToPeer.set(sessionId, peer)
    const existing = ctx.agents.get(sessionId)
    if (existing) return existing

    const handle = await ctx.agents.create({
      sessionId,
      ...(config.defaultAgentCwd ? { meta: { cwd: config.defaultAgentCwd } } : {}),
    })
    ownedHandles.set(sessionId, handle)
    return handle.agent
  }

  async function handleEventFrame(frame: EventFrame): Promise<void> {
    if (disposed || frame.streamKind !== 'SYNC_EVENTS') return
    for (const raw of frame.events) {
      const normalized = normalizeSyncEvent(raw, {
        accountId: config.accountId,
        selfProfile,
        botNames: config.botNames,
        groupRequireMention: config.groupRequireMention,
      })
      if (!normalized) continue
      if (!shouldProcessMessage(normalized, dedupe)) continue

      const sessionId = buildWechatSessionId(config, normalized.peer)
      const agent = await resolveOrCreateAgent(sessionId, normalized.peer)
      const userMessage: CordisUserMessage = {
        id: normalized.eventId || `msg_${randomUUID()}`,
        role: 'user',
        content: [{ type: 'text', text: normalized.text }],
        source: { kind: 'user' },
      }

      if (config.deliveryMode === 'steer') {
        agent.steer(userMessage)
      } else {
        agent.followup(userMessage)
      }
    }
  }

  function handleSessionEvent(session: CordisSession, event: CordisSessionEvent): void {
    if (disposed || event.type !== 'assistant/message') return
    const peer = sessionToPeer.get(session.id)
    if (!peer) return

    const assistantMessage = event.data?.message
    if (!assistantMessage || assistantMessage.role !== 'assistant') return
    if (assistantMessage.id && !sentAssistantIds.mark(assistantMessage.id)) return

    const text = extractAssistantText(assistantMessage)
    if (!text) return

    void client
      .sendTextOnce({ peer, text })
      .then((result) => {
        ctx.logger?.info(
          `dsh-wechat-webot: outbound reply ${result.operationId} settled as ${result.state} (attempts=${result.attempts})`,
        )
      })
      .catch((err) => {
        ctx.logger?.error('dsh-wechat-webot: failed to send outbound WeChat reply', err)
      })
  }

  ctx.effect(() => {
    disposed = false
    const offSessionEvent = ctx.on('session/event', handleSessionEvent)

    void client.start().catch((err: unknown) => {
      ctx.logger?.error('dsh-wechat-webot: failed to start stream client', err)
    })

    return async () => {
      disposed = true
      offSessionEvent()
      await client.stop()
      const handles = [...ownedHandles.values()]
      ownedHandles.clear()
      for (const handle of handles) {
        try {
          await handle.dispose()
        } catch (err) {
          ctx.logger?.warn('dsh-wechat-webot: failed to dispose owned agent handle', err)
        }
      }
      dedupe.clear()
      sentAssistantIds.clear()
      sessionToPeer.clear()
    }
  }, 'dsh-wechat-webot.lifecycle')
}

export default { name, inject, Config, apply }
