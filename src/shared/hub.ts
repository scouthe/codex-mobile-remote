import { z } from 'zod'

// CodexPlusPlus-Hub e7c4ba9, frozen V1. Only explicit true enables a feature.
export const uuid = z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
export const threadId = z.string().regex(/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i)
const name = z.string().regex(/\S/)
const role = z.enum(['view', 'message', 'full'])
const binding = z.object({ hostId: uuid, desktopOnlyRequired: z.literal(true), protocolVersion: z.literal(1) })
const device = z.object({ id: uuid, name, role })
export const paired = z.object({ device, hub: binding, token: z.string().regex(/^[0-9a-f]{64}$/i) })
export const identity = device.extend({ kind: z.literal('device'), hub: binding, host: z.string(), connection: z.enum(['lan', 'tailscale']) })
const flag = z.boolean().nullable()
const features = z.object({
  threads: flag, stream: flag, approval: flag, userInput: flag, projects: flag,
  queue: flag, fork: flag, interrupt: flag, computerUse: flag, browserUse: flag,
  terminal: z.literal(false), messageIntents: z.object({ send: flag, queue: flag, steer: flag }),
  modelSelection: flag.optional(), reasoningEffort: flag.optional(), fastMode: flag.optional(),
  planMode: flag.optional(), fileUpload: flag.optional(),
})
export const capabilities = z.object({
  protocolVersion: z.literal(1), platform: z.literal('windows'), adapter: z.literal('codex-plus-plus'),
  adapterVersion: name, hostId: uuid, deviceId: uuid, hostName: name,
  desktopOnly: z.boolean(), desktopConnected: z.boolean(), sidecarAllowed: z.boolean(),
  instanceEpoch: uuid.nullable(), capabilities: features,
}).refine(c => c.desktopOnly !== c.sidecarAllowed && (c.desktopOnly && c.desktopConnected) === !!c.instanceEpoch)

export type Host = {
  protocol?: 'ordinary' | 'v1'
  hostId: string
  deviceId: string
  name: string
  origin: string
  role: z.infer<typeof role>
  state: 'disconnected' | 'online' | 'offline' | 'suspended' | 'revoked' | 'untrusted'
  instanceEpoch: string | null
  features?: z.infer<typeof features>
}
export const projects = z.object({
  projects: z.array(z.object({ id: name, name, cwd: z.string().regex(/^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\[^\\]+)/) })),
}).refine(p => new Set(p.projects.map(i => i.id)).size === p.projects.length)
export type Project = z.infer<typeof projects>['projects'][number]
export const page = z.object({
  threads: z.array(z.object({
    id: threadId, title: z.string().nullish(), preview: z.string().nullish(),
    cwd: z.string().nullish(), status: z.string().nullish(), updatedAt: z.number().nullish(),
  })), nextCursor: z.string().nullable(),
})
export type Page = z.infer<typeof page>
export const turns = z.array(z.object({
  turnId: name, status: z.string().optional(), error: z.object({ message: z.string() }).nullish(),
  items: z.array(z.object({ type: name, id: z.string().optional(), text: z.string().nullish(),
    phase: z.string().nullish(), content: z.unknown().optional() })),
}))
export const earlier = z.object({ turns, earlierCursor: z.string().nullish(), truncatedTurns: z.number().int().nonnegative().optional() })
export const pending = z.object({
  id: z.union([z.number().int(), name]), method: name, params: z.record(z.string(), z.unknown()),
})
export const meta = z.object({
  model: z.string().nullish(),
  controls: z.object({ model: z.string().nullish(), effort: z.string().nullish(), serviceTier: z.string().nullish() }).nullish(),
  live: z.boolean().optional(), desktopManaged: z.boolean().optional(), headless: z.boolean().optional(),
  viewerRole: role.optional(),
  threadId, title: z.string().nullish(), runtime: z.string().nullish(), requests: z.array(pending).optional(),
  earlierCursor: z.string().nullish(), truncatedTurns: z.number().int().nonnegative().optional(),
})
export const snapshot = meta.extend({ turns })
export type ThreadView = z.infer<typeof snapshot> & { requiresStandard?: boolean }
export type Pending = z.infer<typeof pending>
export type Earlier = z.infer<typeof earlier>

const writing = z.object({ clientRequestId: uuid, text: name, attachments: z.tuple([]).optional() })
export const message = z.discriminatedUnion('intent', [
  writing.extend({ intent: z.literal('steer'), expectedTurnId: name }).strict(),
  writing.extend({ intent: z.enum(['send', 'queue']) }).strict(),
])
export const interrupt = z.object({ clientRequestId: uuid, expectedTurnId: name }).strict()
export type Action = z.infer<typeof message> | z.infer<typeof interrupt>
export const queued = z.object({ items: z.array(z.object({ id: name, text: z.string(), editable: z.boolean().optional() })) })
export type RemoteQueue = z.infer<typeof queued>['items']
export { requestKey, threadKey } from './hubKeys.js'
