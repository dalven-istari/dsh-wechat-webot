import type { NormalizedInboundMessage, RawSyncEvent, SelfProfile } from './types.js'

export interface NormalizeOptions {
  accountId: string
  selfProfile?: SelfProfile
  botNames?: string[]
  groupRequireMention: boolean
}

export class BoundedDedupeCache {
  private readonly maxEntries: number
  private readonly seen = new Map<string, true>()

  constructor(maxEntries = 2048) {
    this.maxEntries = maxEntries
  }

  has(key: string): boolean {
    return this.seen.has(key)
  }

  mark(key: string): boolean {
    if (this.seen.has(key)) {
      return false
    }
    this.seen.set(key, true)
    if (this.seen.size > this.maxEntries) {
      const oldest = this.seen.keys().next().value
      if (oldest !== undefined) {
        this.seen.delete(oldest)
      }
    }
    return true
  }

  clear(): void {
    this.seen.clear()
  }
}

export function isGroupPeer(peer: string): boolean {
  return peer.endsWith('@chatroom')
}

function asNonEmptyString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return String(value)
  }
  return undefined
}

function collectBotMentionNames(options: NormalizeOptions): string[] {
  const names = new Set<string>()
  names.add(options.accountId)
  const profile = options.selfProfile
  if (profile) {
    for (const candidate of [
      profile.accountId,
      profile.wxid,
      profile.nickName,
      profile.nickname,
      profile.alias,
      profile.displayName,
    ]) {
      const normalized = asNonEmptyString(candidate)
      if (normalized) names.add(normalized)
    }
  }
  if (options.botNames) {
    for (const name of options.botNames) {
      const normalized = asNonEmptyString(name)
      if (normalized) names.add(normalized)
    }
  }
  return [...names]
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function extractMentions(raw: RawSyncEvent): string[] {
  const result: string[] = []
  for (const field of [raw.mentions, raw.mentionedIds]) {
    if (!Array.isArray(field)) continue
    for (const item of field) {
      const value = asNonEmptyString(item)
      if (value && !result.includes(value)) {
        result.push(value)
      }
    }
  }
  return result
}

function stripLeadingBotMention(text: string, names: string[]): string {
  let output = text
  for (const name of names) {
    const pattern = new RegExp(`^@${escapeRegExp(name)}(?:\\u2005|\\s|[:：,，])*`, 'i')
    if (pattern.test(output)) {
      output = output.replace(pattern, '').trimStart()
    }
  }
  return output.trim()
}

function parseTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value
  }
  if (typeof value === 'string') {
    const asNumber = Number(value)
    if (Number.isFinite(asNumber)) return asNumber
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return Date.now()
}

export function normalizeSyncEvent(
  raw: RawSyncEvent,
  options: NormalizeOptions,
): NormalizedInboundMessage | null {
  if (raw.isSelf === true || raw.fromSelf === true) {
    return null
  }
  if (raw.direction === 'out' || raw.direction === 'outbound') {
    return null
  }

  const eventType = (asNonEmptyString(raw.type) ?? asNonEmptyString(raw.kind) ?? 'MESSAGE').toUpperCase()
  const ignoredTypes = new Set(['SYSTEM', 'HEARTBEAT', 'ACK', 'RECEIPT', 'PRESENCE', 'TYPING'])
  if (ignoredTypes.has(eventType)) {
    return null
  }

  const peer =
    asNonEmptyString(raw.peer) ??
    asNonEmptyString(raw.chatRoomId) ??
    asNonEmptyString(raw.roomId) ??
    asNonEmptyString(raw.fromUser) ??
    asNonEmptyString(raw.sender) ??
    asNonEmptyString(raw.senderId)

  if (!peer) {
    return null
  }

  const sender =
    asNonEmptyString(raw.sender) ??
    asNonEmptyString(raw.senderId) ??
    asNonEmptyString(raw.fromUser) ??
    peer

  if (sender === options.accountId && !raw.roomId && !raw.chatRoomId && !isGroupPeer(peer)) {
    return null
  }

  const serverId = asNonEmptyString(raw.serverId) ?? asNonEmptyString(raw.msgId)
  const eventId = asNonEmptyString(raw.eventId) ?? asNonEmptyString(raw.id) ?? serverId
  if (!eventId) {
    return null
  }

  const rawText =
    asNonEmptyString(raw.text) ??
    asNonEmptyString(raw.content) ??
    asNonEmptyString(raw.body) ??
    ''

  const mediaType = asNonEmptyString(raw.mediaType)?.toLowerCase() ?? (rawText ? 'text' : 'unknown')
  if (!rawText && mediaType === 'unknown') {
    return null
  }

  const isGroup = isGroupPeer(peer)
  const mentions = extractMentions(raw)
  const botNames = collectBotMentionNames(options)
  const lowerNames = new Set(botNames.map((n) => n.toLowerCase()))

  const mentionedById = mentions.some((m) => lowerNames.has(m.toLowerCase()))
  const mentionedByText = botNames.some((name) => {
    const pattern = new RegExp(`@${escapeRegExp(name)}(?:\\u2005|\\s|$|[:：,，])`, 'i')
    return pattern.test(rawText)
  })
  const atMe = raw.atMe === true || mentionedById || mentionedByText

  if (isGroup && options.groupRequireMention && !atMe) {
    return null
  }

  const text = isGroup && atMe ? stripLeadingBotMention(rawText, botNames) : rawText.trim()
  const finalText = text.length > 0 ? text : rawText.trim()

  return {
    eventId,
    serverId,
    peer,
    sender,
    senderName: asNonEmptyString(raw.senderName),
    isGroup,
    text: finalText,
    rawText,
    mentions,
    atMe,
    mediaType,
    fileName: asNonEmptyString(raw.fileName),
    timestamp: parseTimestamp(raw.timestamp),
    raw,
  }
}

export function shouldProcessMessage(
  message: NormalizedInboundMessage,
  dedupe: BoundedDedupeCache,
): boolean {
  const keys = [`event:${message.eventId}`]
  if (message.serverId) {
    keys.push(`server:${message.serverId}`)
  }
  for (const key of keys) {
    if (dedupe.has(key)) {
      return false
    }
  }
  for (const key of keys) {
    dedupe.mark(key)
  }
  return true
}
