import { z } from 'zod'

export const CONSUMER_ID_REGEX = /^[A-Za-z0-9_-]{16,64}$/

export const ConfigSchema = z
  .object({
    baseUrl: z
      .string()
      .trim()
      .url('baseUrl must be a valid http(s) URL')
      .refine(
        (value) => value.startsWith('https://') || value.startsWith('http://'),
        'baseUrl must use http:// or https://',
      )
      .transform((value) => value.replace(/\/+$/, '')),
    apiKey: z.string().trim().min(1, 'apiKey is required'),
    deviceId: z.string().trim().min(1, 'deviceId is required'),
    accountId: z.string().trim().min(1, 'accountId is required'),
    consumerId: z
      .string()
      .trim()
      .regex(
        CONSUMER_ID_REGEX,
        'consumerId must be 16..64 characters matching ^[A-Za-z0-9_-]{16,64}$',
      ),
    subscriptions: z
      .array(z.string().trim().min(1))
      .min(1, 'subscriptions must contain at least one event type')
      .default(['MESSAGE']),
    groupRequireMention: z.boolean().default(true),
    deliveryMode: z.enum(['followup', 'steer']).default('followup'),
    heartbeatFallbackMs: z.number().int().positive().default(45_000),
    pollIntervalMs: z.number().int().positive().default(1_000),
    pollMaxAttempts: z.number().int().positive().default(30),
    reconnectMinMs: z.number().int().positive().default(1_000),
    reconnectMaxMs: z.number().int().positive().default(30_000),
    defaultAgentCwd: z.string().trim().min(1).optional(),
    botNames: z.array(z.string().trim().min(1)).optional(),
  })
  .refine((cfg) => cfg.reconnectMaxMs >= cfg.reconnectMinMs, {
    message: 'reconnectMaxMs must be greater than or equal to reconnectMinMs',
    path: ['reconnectMaxMs'],
  })

export type PluginConfigInput = z.input<typeof ConfigSchema>
export type PluginConfig = z.output<typeof ConfigSchema>

export interface SchemasteryFieldMeta {
  type: string
  required?: boolean
  default?: unknown
  description: string
  values?: readonly string[]
}

export interface SchemasteryCompatibleConfig {
  (input: unknown): PluginConfig
  readonly type: 'object'
  readonly meta: { readonly description: string }
  readonly dict: Record<string, SchemasteryFieldMeta>
  readonly schema: typeof ConfigSchema
  parse(input: unknown): PluginConfig
  safeParse(input: unknown): ReturnType<typeof ConfigSchema.safeParse>
  validate(input: unknown): PluginConfig
}

const configDict: Record<string, SchemasteryFieldMeta> = {
  baseUrl: {
    type: 'string',
    required: true,
    default: 'https://api.wechatwe.bot',
    description: 'WeChat WebOT API base URL (cloud or local client loopback endpoint).',
  },
  apiKey: {
    type: 'string',
    required: true,
    description: 'Public API key issued for the bound WeChat WebOT device.',
  },
  deviceId: {
    type: 'string',
    required: true,
    description: 'Bound WeChat WebOT virtual device ID.',
  },
  accountId: {
    type: 'string',
    required: true,
    description: 'Bound WeChat account ID.',
  },
  consumerId: {
    type: 'string',
    required: true,
    description: 'Unique stream consumer ID matching ^[A-Za-z0-9_-]{16,64}$.',
  },
  subscriptions: {
    type: 'list',
    required: false,
    default: ['MESSAGE'],
    description: 'Event subscription categories passed when opening the stream.',
  },
  groupRequireMention: {
    type: 'boolean',
    required: false,
    default: true,
    description: 'Require @mention before forwarding @chatroom group messages to an agent.',
  },
  deliveryMode: {
    type: 'union',
    required: false,
    default: 'followup',
    values: ['followup', 'steer'],
    description: 'How inbound messages are delivered into the target Cordis agent inbox.',
  },
  heartbeatFallbackMs: {
    type: 'number',
    required: false,
    default: 45_000,
    description: 'Fallback idle timeout (ms) before treating a silent stream as stale and reconnecting.',
  },
  pollIntervalMs: {
    type: 'number',
    required: false,
    default: 1_000,
    description: 'Delay (ms) between polling attempts for async outbound send operations.',
  },
  pollMaxAttempts: {
    type: 'number',
    required: false,
    default: 30,
    description: 'Maximum poll attempts when an outbound send remains QUEUED, MAY_HAVE_SENT, or UNKNOWN.',
  },
  reconnectMinMs: {
    type: 'number',
    required: false,
    default: 1_000,
    description: 'Minimum exponential backoff delay (ms) before reconnecting with a fresh ticket.',
  },
  reconnectMaxMs: {
    type: 'number',
    required: false,
    default: 30_000,
    description: 'Maximum exponential backoff delay (ms) before reconnecting with a fresh ticket.',
  },
  defaultAgentCwd: {
    type: 'string',
    required: false,
    description: 'Optional working directory metadata passed when creating a new agent session.',
  },
  botNames: {
    type: 'list',
    required: false,
    description: 'Optional additional display names recognized as @mentions in group chats.',
  },
}

function parseConfig(input: unknown): PluginConfig {
  return ConfigSchema.parse(input)
}

export const Config: SchemasteryCompatibleConfig = Object.assign(parseConfig, {
  type: 'object' as const,
  meta: {
    description:
      'Configuration for dsh-wechat-webot (WeChat WebOT webot.stream.v1 channel plugin).',
  },
  dict: configDict,
  schema: ConfigSchema,
  parse: parseConfig,
  safeParse: (input: unknown) => ConfigSchema.safeParse(input),
  validate: parseConfig,
})
