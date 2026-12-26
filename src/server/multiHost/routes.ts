import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { createMirrorGateway } from './mirror.js'
import { z } from 'zod'
import { REASONING_EFFORTS } from '../../types/codex.js'
import { interrupt, message, threadId, uuid } from '../../shared/hub.js'
import { HubStore } from './store.js'
import { HostManager } from './manager.js'
import { HubError } from './transport.js'
import { streamThread } from './stream.js'
import { OrdinaryDevices } from './ordinary.js'

const display = z.string().trim().max(40).regex(/^[^\x00-\x1f]*$/)
const hostId = z.union([uuid, z.string().regex(/^win-[a-f0-9-]{36}$/)])
const scopeSchema = z.object({ hostId, deviceId: uuid, instanceEpoch: uuid })
const cursor = z.string().max(16384).default('')
const input = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }),
  z.object({ op: z.literal('pair'), link: z.string().max(4096), name: display }),
  z.object({ op: z.literal('rename'), hostId, name: display.min(1) }),
  z.object({ op: z.literal('remove'), hostId }),
  z.object({ op: z.literal('connect'), hostId }),
  z.object({ op: z.literal('acknowledge'), hostId, id: uuid }),
  scopeSchema.extend({ op: z.literal('projects') }),
  scopeSchema.extend({ op: z.literal('create'), projectId: z.string().min(1) }),
  scopeSchema.extend({ op: z.literal('folders'), path: z.string().min(1).max(32767) }).strict(),
  scopeSchema.extend({ op: z.literal('createWindows'), cwd: z.string().min(1).max(32767), clientRequestId: uuid }).strict(),
  scopeSchema.extend({ op: z.literal('windowsSpeed'), threadId, speed: z.enum(['standard', 'fast']) }).strict(),
  scopeSchema.extend({ op: z.literal('windowsModels'), threadId }).strict(),
  scopeSchema.extend({ op: z.literal('windowsModel'), threadId, model: z.string().min(1).max(512) }).strict(),
  scopeSchema.extend({ op: z.literal('windowsEffort'), threadId, expectedModel: z.string().min(1).max(512),
    effort: z.enum(REASONING_EFFORTS).nullable() }).strict(),
  scopeSchema.extend({ op: z.literal('listThreads'), cursor }),
  scopeSchema.extend({ op: z.literal('changes'), since: cursor }),
  scopeSchema.extend({ op: z.literal('view'), threadId }),
  scopeSchema.extend({ op: z.literal('queue'), threadId }),
  scopeSchema.extend({ op: z.literal('history'), threadId, before: z.string().min(1), cursor }),
  scopeSchema.extend({ op: z.literal('message'), threadId, action: message }),
  scopeSchema.extend({ op: z.literal('interrupt'), threadId, action: interrupt }),
  scopeSchema.extend({ op: z.literal('reply'), threadId, key: z.string().min(1), answer: z.unknown() }),
])

async function dispatch(manager: HostManager, data: z.infer<typeof input>, res: ServerResponse) {
  switch (data.op) {
    case 'list': return { hosts: manager.list(), unknown: manager.store.outstanding }
    case 'pair': return manager.pair(data.link, data.name)
    case 'connect': return manager.connect(data.hostId)
    case 'rename': return manager.rename(data.hostId, data.name)
    case 'remove': manager.remove(data.hostId); return {}
    case 'acknowledge': manager.store.acknowledge(data.hostId, data.id); return {}
    case 'projects': return manager.projects(data)
    case 'create': return manager.create(data, data.projectId)
    case 'folders': return manager.folders(data, data.path)
    case 'createWindows': return manager.createWindows(data, data.cwd, data.clientRequestId)
    case 'windowsSpeed': return { speed: await manager.windowsSpeed(data, data.threadId, data.speed) }
    case 'windowsModels': return manager.windowsModels(data, data.threadId)
    case 'windowsModel': return manager.setWindowsModel(data, data.threadId, data.model)
    case 'windowsEffort': return manager.setWindowsModel(data, data.threadId, data.expectedModel, data.effort)
    case 'listThreads': return manager.listThreads(data, data.cursor)
    case 'changes': {
      const poll = new AbortController()
      res.once('close', () => poll.abort())
      return manager.changes(data, data.since, poll.signal)
    }
    case 'view': return manager.view(data, data.threadId)
    case 'history': return manager.history(data, data.threadId, data.before, data.cursor)
    case 'queue': return manager.queue(data, data.threadId)
    case 'message':
    case 'interrupt': return manager.write(data, data.threadId, data.action)
    case 'reply': return manager.reply(data, data.threadId, data.key, data.answer)
  }
}

async function body<T>(req: IncomingMessage, schema: z.ZodType<T>): Promise<T> {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new HubError('INVALID_REQUEST')
  let bytes = 0
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    if ((bytes += chunk.length) > 1 << 20) throw new HubError('INVALID_REQUEST', 413)
    chunks.push(chunk)
  }
  try { return schema.parse(JSON.parse(Buffer.concat(chunks).toString())) }
  catch { throw new HubError('INVALID_REQUEST') }
}

const ordinaryInput = z.discriminatedUnion('op', [
  z.object({ op: z.literal('list') }).strict(),
  z.object({ op: z.literal('pair'), link: z.string().max(4096), role: z.enum(['view','message','full']).optional() }).strict(),
  z.object({ op: z.literal('verify'), deviceId: z.string().uuid() }).strict(),
  z.object({ op: z.literal('remove'), deviceId: z.string().uuid() }).strict(),
])
export function createHubBridge(
  auth: { hasPassword(): boolean; isRequestAuthorized(req: IncomingMessage): boolean },
  store?: HubStore,
  options: { ordinaryOnly?: boolean; devices?: OrdinaryDevices } = {},
) {
  let ordinary = options.devices
  let manager: HostManager | undefined
  let windows: HostManager | undefined
  const mirrors = createMirrorGateway()
  async function handle(req: IncomingMessage, res: ServerResponse) {
    if (!auth.hasPassword()) throw new HubError('PASSWORD_REQUIRED', 403)
    const authorized = () => auth.isRequestAuthorized(req)
    if (!authorized()) throw new HubError('LOGIN_REQUIRED', 401)
    if (req.headers['sec-fetch-site'] === 'cross-site'
      || (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host)) throw new HubError('PERMISSION_DENIED', 403)
    const url = new URL(req.url!, 'http://localhost')
    ordinary ??= new OrdinaryDevices(undefined, undefined, !!options.ordinaryOnly)
    if (url.pathname === '/hub-api/ordinary' && req.method === 'POST') {
      const data = await body(req, ordinaryInput)
      try {
        if (data.op === 'pair') await ordinary.pair(data.link, data.role)
        if (data.op === 'verify') await ordinary.verify(data.deviceId)
        if (data.op === 'remove') ordinary.remove(data.deviceId)
      } finally { windows?.syncBindings() }
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(JSON.stringify(ordinary.list()))
      return
    }
    if (options.ordinaryOnly) throw new HubError('PERMISSION_DENIED', 403)
    manager ??= new HostManager(store ?? new HubStore())
    windows ??= new HostManager(ordinary.store, undefined, true)
    if (req.method === 'GET' && url.pathname === '/hub-api/events') {
      const query = Object.fromEntries(url.searchParams)
      const scope = scopeSchema.extend({ threadId }).parse(query)
      return streamThread(scope.hostId.startsWith('win-') ? windows : manager, scope, scope.threadId, res, authorized)
    }
    if (req.method !== 'POST' || url.pathname !== '/hub-api/call') throw new HubError('INVALID_REQUEST')
    const data = await body(req, input)
    const result = data.op === 'list' ? {
      hosts: [...windows.list(), ...manager.list()],
      unknown: [...windows.store.outstanding, ...manager.store.outstanding],
    } : await dispatch('hostId' in data && data.hostId.startsWith('win-') ? windows : manager, data, res)
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
    res.end(JSON.stringify(result))
  }
  return {
    dispose: () => { mirrors.close(); manager?.close(); windows?.close() },
    upgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
      const authorized = () => auth.hasPassword() && auth.isRequestAuthorized(req)
      const url = new URL(req.url!, 'http://localhost')
      const scope = scopeSchema.strict().safeParse(Object.fromEntries(url.searchParams))
      const origin = req.headers.origin
      if (url.pathname !== '/hub-api/mirror' || !windows || options.ordinaryOnly || !scope.success
        || !origin || !['http://' + req.headers.host, 'https://' + req.headers.host].includes(origin)
        || req.headers['sec-fetch-site'] === 'cross-site') {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
        return
      }
      mirrors.upgrade(req, socket, head, windows, scope.data, authorized)
    },
    middleware(req: IncomingMessage, res: ServerResponse, next: () => void) {
      if (!req.url?.startsWith('/hub-api/')) return next()
      void handle(req, res).catch(err => {
        if (res.headersSent || res.destroyed) return res.end()
        const error = err instanceof HubError ? err : new HubError('HUB_UNAVAILABLE', 502)
        res.writeHead(error.status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
        res.end(JSON.stringify({ error: error.code }))
      })
    },
  }
}
