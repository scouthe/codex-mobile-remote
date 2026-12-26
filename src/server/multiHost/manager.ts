import { z } from 'zod'
import { randomUUID } from 'node:crypto'
import { ordinaryIdentity } from './ordinary.js'
import { REASONING_EFFORTS, type ReasoningEffort } from '../../types/codex.js'
import { normalizeReasoningEffort } from '../../modelCapabilities.js'
import { localDrivePath, windowsModelOf, windowsSpeedOf, type CreatedWindowsThread, type WindowsFolders, type WindowsModels, type WindowsSpeed } from '../../shared/windows.js'
import {
  capabilities, identity, paired, projects, page, snapshot, earlier, queued,
  threadId, requestKey, type Host, type Action, type Pending, type ThreadView,
} from '../../shared/hub.js'
import { call, HubError, parsePairLink } from './transport.js'
import { HubStore, type RecordHost, type Tracked } from './store.js'

export type Connection = { host: Host; record: RecordHost; stop: AbortController }
export type Scope = { hostId: string; deviceId: string; instanceEpoch: string }
export const remotePath = (id: string) => '/api/threads/' + threadId.parse(id)

const localPath = z.string().transform(localDrivePath).pipe(z.string().min(1))
const modelId = z.string().max(512).regex(/\S/)
const modelOptions = z.object({
  models: z.array(z.object({ id: modelId, label: z.string().nullish(),
    efforts: z.array(z.string()).nullish(), defaultEffort: z.string().nullish() })),
  current: z.object({ model: modelId.nullish(), effort: z.string().nullish() }).nullish(),
})
const modelReceipt = z.object({
  threadId, model: modelId.nullish(),
  controls: z.object({ model: modelId.nullish(), effort: z.string().nullish(), serviceTier: z.string().nullish() }).nullish(),
})
const folders = z.object({
  path: localPath,
  parent: localPath.nullable(),
  entries: z.array(z.object({ path: localPath, name: z.string().min(1), git: z.boolean() })),
  truncated: z.boolean(),
})

function publicHost(record: RecordHost, ordinary = false): Host {
  const { hostId, deviceId, name, origin } = record
  return { hostId: ordinary ? 'win-' + hostId : hostId, deviceId, name, origin,
    protocol: ordinary ? 'ordinary' : 'v1', state: record.token ? 'disconnected' : 'revoked', role: 'view', instanceEpoch: null }
}

export function verifyReceipt(result: unknown, id: string, action: Action) {
  const row = z.object({
    threadId, clientRequestId: z.string(), intent: z.string().optional(),
    disposition: z.string(), turnId: z.string().regex(/\S/).optional(),
    queueItemId: z.string().regex(/\S/).optional(), replayed: z.boolean(),
  }).safeParse(result)
  const r = row.data
  const unknown = new HubError('RESULT_UNKNOWN', 502)
  if (!r || r.threadId !== id || r.clientRequestId !== action.clientRequestId) throw unknown
  if ('expectedTurnId' in action) {
    if (action.expectedTurnId !== r.turnId || r.queueItemId) throw unknown
    if ('intent' in action
      ? r.intent !== 'steer' || r.disposition !== 'steered'
      : r.intent !== undefined || r.disposition !== 'interrupt_requested') throw unknown
  } else if (action.intent !== r.intent || !(r.disposition === 'started' && r.turnId && !r.queueItemId
    || r.intent === 'queue' && r.disposition === 'queued' && r.queueItemId && !r.turnId)) throw unknown
  return r
}

export class HostManager {
  private readonly connections = new Map<string, Connection>()
  private readonly connecting = new Map<string, Promise<Host>>()
  private readonly pairing = new Set<string>()
  private readonly replying = new Set<string>()
  private readonly writing = new Set<string>()
  private closed = false

  constructor(readonly store: HubStore, private readonly send = call, readonly ordinary = false) {
    for (const record of store.records) this.install(record)
  }

  private install(record: RecordHost) {
    const c = { record, host: publicHost(record, this.ordinary), stop: new AbortController() }
    this.connections.set(c.host.hostId, c)
    return c
  }

  list() {
    return [...this.connections.values()].map(c => c.host)
  }

  syncBindings() {
    for (const c of this.connections.values()) {
      if (!this.store.records.some(r => r.hostId === c.record.hostId && r.token === c.record.token)) {
        this.connections.delete(c.host.hostId)
        this.connecting.delete(c.host.hostId)
        c.stop.abort()
      }
    }
    for (const record of this.store.records) {
      if (!this.connections.has(publicHost(record, this.ordinary).hostId)) this.install(record)
    }
  }

  private get(id: string) {
    const c = this.connections.get(id)
    if (!c || this.closed) throw new HubError('HOST_NOT_FOUND', 404)
    return c
  }

  private async handshake(record: RecordHost, signal?: AbortSignal): Promise<Host> {
    if (!record.token) throw new HubError('DEVICE_REVOKED', 401)
    if (this.ordinary) {
      const me = await ordinaryIdentity(record, this.send, signal)
      const base = publicHost(record, true)
      const prior = this.connections.get(base.hostId)?.host
      const writable = me.role !== 'view'
      // This generation only fences Ubuntu callbacks. It is never sent to Codex++.
      const instanceEpoch = prior?.role === me.role && prior.instanceEpoch || randomUUID()
      return { ...base, state: 'online', role: me.role, instanceEpoch, features: {
        threads: true, stream: true, projects: false, fork: false, queue: writable,
        terminal: false, computerUse: null, browserUse: null, interrupt: writable,
        approval: me.role === 'full', userInput: me.role === 'full',
        modelSelection: me.role === 'full', reasoningEffort: me.role === 'full',
        messageIntents: { send: writable, queue: writable, steer: writable },
      } }
    }
    const me = identity.safeParse(await this.send(record, '/api/me', undefined, signal))
    if (!me.success || me.data.id !== record.deviceId || me.data.hub.hostId !== record.hostId) {
      throw new HubError('BINDING_MISMATCH', 403)
    }
    const caps = capabilities.safeParse(await this.send(record, '/api/hub/v1/capabilities', undefined, signal))
    if (!caps.success || caps.data.hostId !== record.hostId || caps.data.deviceId !== record.deviceId) {
      throw new HubError('BINDING_MISMATCH', 403)
    }
    const { desktopOnly, instanceEpoch, capabilities: features, hostName } = caps.data
    return { ...publicHost(record), role: me.data.role, instanceEpoch, features, name: record.name || hostName,
      state: !desktopOnly ? 'suspended' : instanceEpoch ? 'online' : 'offline' }
  }

  async pair(link: string, name: string) {
    if (this.ordinary) throw new HubError('INVALID_PAIR_LINK')
    const { hostId, origin, code, fingerprint } = parsePairLink(link)
    if (this.pairing.has(hostId) || this.connections.get(hostId)?.record.token
      || this.store.records.some(r => r.token && r.origin === origin)) throw new HubError('ALREADY_PAIRED', 409)
    this.pairing.add(hostId)
    try {
      const p = paired.safeParse(await this.send({ origin, fingerprint }, '/api/pair', {
        name: 'Codex Remote · Ubuntu Hub', code, hub: { protocolVersion: 1, desktopOnlyRequired: true, hostId },
      }))
      if (!p.success || p.data.hub.hostId !== hostId) throw new HubError('INVALID_BINDING', 403)
      const record = { hostId, name, origin, fingerprint, deviceId: p.data.device.id, token: p.data.token }
      const host = await this.handshake(record)
      if (this.closed) throw new HubError('OFFLINE', 503)
      record.name = host.name
      this.store.replace(hostId, record)
      this.install(record).host = host
      return host
    } finally { this.pairing.delete(hostId) }
  }

  rename(id: string, name: string) {
    const c = this.get(id)
    this.store.replace(c.record.hostId, { ...c.record, name })
    c.record.name = c.host.name = name
    return c.host
  }

  remove(id: string) {
    const c = this.get(id)
    this.store.replace(c.record.hostId)
    this.connections.delete(id)
    this.connecting.delete(id)
    c.stop.abort()
  }

  close() {
    this.closed = true
    for (const c of this.connections.values()) c.stop.abort()
  }

  invalidate(c: Connection, code: string) {
    if (this.connections.get(c.host.hostId) !== c || this.closed || c.host.state === 'revoked') return
    c.host = { ...publicHost(c.record, this.ordinary), state: code === 'DEVICE_REVOKED' ? 'revoked'
      : code === 'DESKTOP_ONLY_REQUIRED' ? 'suspended'
      : ['IDENTITY_MISMATCH', 'BINDING_MISMATCH', 'CERTIFICATE_MISMATCH', 'PROTOCOL_MISMATCH', 'UNTRUSTED_ENDPOINT'].includes(code)
        ? 'untrusted' : 'offline' }
    c.stop.abort()
    if (code === 'DEVICE_REVOKED') {
      c.record.token = ''
      this.store.replace(c.record.hostId, c.record)
    }
  }

  connect(id: string): Promise<Host> {
    const pending = this.connecting.get(id)
    if (pending) return pending
    const c = this.get(id)
    const wasDisconnected = c.stop.signal.aborted
    const check = this.handshake(c.record).then(host => {
      if (!wasDisconnected && c.stop.signal.aborted) throw new HubError('DESKTOP_DISCONNECTED', 409)
      if (this.closed || this.connections.get(id) !== c || !c.record.token) throw new HubError('HOST_CHANGED', 409)
      if (c.stop.signal.aborted || c.host.instanceEpoch !== host.instanceEpoch || c.host.role !== host.role) {
        const next = this.install(c.record)
        next.host = host
        c.stop.abort()
      } else c.host = host
      return host
    }).catch(err => {
      if (wasDisconnected || !c.stop.signal.aborted) this.invalidate(c, err instanceof HubError ? err.code : 'OFFLINE')
      throw err
    }).finally(() => {
      if (this.connecting.get(id) === check) this.connecting.delete(id)
    })
    this.connecting.set(id, check)
    return check
  }

  current(scope: Scope, role: Host['role'] = 'view') {
    const c = this.get(scope.hostId)
    if (c.stop.signal.aborted || c.host.state !== 'online' || c.host.deviceId !== scope.deviceId
      || c.host.instanceEpoch !== scope.instanceEpoch) throw new HubError('DESKTOP_DISCONNECTED', 409)
    if (role !== 'view' && c.host.role !== 'full' && c.host.role !== role) throw new HubError('PERMISSION_DENIED', 403)
    if (!c.host.features?.threads) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    return c
  }

  private async dispatch(scope: Scope, path: string, body?: object | null, cancelled?: AbortSignal) {
    const c = this.current(scope)
    const poll = cancelled && new AbortController()
    const abort = () => poll?.abort()
    if (poll) {
      cancelled?.addEventListener('abort', abort, { once: true })
      c.stop.signal.addEventListener('abort', abort, { once: true })
    }
    try {
      if (cancelled?.aborted) throw new HubError('CANCELLED', 409)
      const access = this.ordinary ? c.record : { ...c.record, instanceEpoch: scope.instanceEpoch }
      const result = await this.send(access, path, body, poll?.signal ?? c.stop.signal)
      if (c.stop.signal.aborted) throw new HubError(body !== undefined ? 'RESULT_UNKNOWN' : 'DESKTOP_DISCONNECTED', 409)
      return result
    } catch (err) {
      if (err instanceof HubError && ['DEVICE_REVOKED','DESKTOP_DISCONNECTED','DESKTOP_ONLY_REQUIRED',
        'PERMISSION_DENIED','DESKTOP_OFFLINE','PROTOCOL_MISMATCH','CERTIFICATE_MISMATCH','UNTRUSTED_ENDPOINT'].includes(err.code)) {
        this.invalidate(c, err.code)
      }
      throw err
    } finally {
      cancelled?.removeEventListener('abort', abort)
      c.stop.signal.removeEventListener('abort', abort)
    }
  }

  async projects(scope: Scope) {
    if (!this.current(scope, 'message').host.features?.projects) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    const data = projects.safeParse(await this.dispatch(scope, '/api/hub/v1/projects'))
    if (!data.success) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    return data.data.projects
  }

  private async ordinaryAccess(scope: Scope, role: 'message' | 'full') {
    if (!this.ordinary) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    this.current(scope, role)
    await this.connect(scope.hostId)
    return this.current(scope, role)
  }

  async folders(scope: Scope, path: string): Promise<WindowsFolders> {
    const cwd = path === '~' ? path : localDrivePath(path)
    if (!cwd) throw new HubError('INVALID_DIRECTORY')
    this.current(scope, 'message')
    if (!this.ordinary) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    const result = folders.safeParse(await this.dispatch(scope, '/api/fs/dirs?path=' + encodeURIComponent(cwd)))
    if (!result.success || (cwd !== '~' && result.data.path.toLowerCase() !== cwd.toLowerCase())) {
      throw new HubError('INVALID_DIRECTORY')
    }
    return result.data
  }

  async windowsModels(scope: Scope, id: string): Promise<WindowsModels> {
    if (!this.ordinary) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    this.current(scope, 'full')
    const result = modelOptions.safeParse(await this.dispatch(scope, remotePath(id) + '/options'))
    if (!result.success) throw new HubError('MODEL_LIST_UNAVAILABLE', 502)
    // Keep the exact Windows IDs, including any provider prefix. No Ubuntu fallback.
    const models = new Map<string, WindowsModels['models'][number]>()
    for (const row of result.data.models) {
      const efforts = REASONING_EFFORTS.filter(e => row.efforts?.includes(e))
      const defaultEffort = efforts.find(e => e === row.defaultEffort && e !== 'persistent') ?? null
      models.set(row.id, { id: row.id, label: row.label?.trim() || row.id, efforts, defaultEffort })
    }
    const current = result.data.current
    return { models: [...models.values()], current: current?.model ?? null,
      effort: normalizeReasoningEffort(current?.effort) || null }
  }

  async setWindowsModel(scope: Scope, id: string, model: string, effort?: ReasoningEffort | null) {
    await this.ordinaryAccess(scope, 'full')
    const key = JSON.stringify([scope.hostId, id])
    if (this.writing.has(key)) throw new HubError('REQUEST_IN_PROGRESS', 409)
    this.writing.add(key)
    try {
      const options = await this.windowsModels(scope, id)
      const selected = options.models.find(row => row.id === model)
      if (!selected) throw new HubError('MODEL_NOT_AVAILABLE', 409)
      const view = await this.view(scope, id)
      if (view.runtime === 'active' || view.turns.at(-1)?.status === 'inProgress') throw new HubError('THREAD_BUSY', 409)
      // An effort selection must never silently switch back to a stale model.
      if (effort !== undefined) {
        if (options.current !== model || windowsModelOf(view) !== model) throw new HubError('MODEL_CHANGED', 409)
        if (effort !== null && !selected.efforts.includes(effort)) throw new HubError('EFFORT_NOT_AVAILABLE', 409)
      }
      this.current(scope, 'full')
      const change = effort !== undefined ? { effort }
        : options.effort === 'persistent' && !selected.efforts.includes('persistent')
          ? { model, effort: selected.defaultEffort } : { model }
      const result = modelReceipt.safeParse(await this.dispatch(scope, remotePath(id) + '/settings', change))
      if (!result.success || result.data.threadId !== id || windowsModelOf(result.data) !== model) {
        throw new HubError('RESULT_UNKNOWN', 502)
      }
      const controls = result.data.controls
      if (change.effort !== undefined && controls?.effort !== change.effort &&
        !(change.effort === null && controls?.effort === selected.defaultEffort)) {
        throw new HubError('RESULT_UNKNOWN', 502)
      }
      return { model, effort: controls?.effort, serviceTier: controls?.serviceTier }
    } finally { this.writing.delete(key) }
  }

  async windowsSpeed(scope: Scope, id: string, speed: WindowsSpeed) {
    await this.ordinaryAccess(scope, 'full')
    const serviceTier = speed === 'fast' ? 'fast' : null
    const result = await this.dispatch(scope, remotePath(id) + '/settings', { serviceTier })
    const response = z.object({ threadId, controls: z.object({ serviceTier: z.string().nullable() }) }).safeParse(result)
    if (response.data?.threadId !== id || windowsSpeedOf(response.data.controls.serviceTier) !== speed) {
      throw new HubError('RESULT_UNKNOWN', 502)
    }
    this.store.setInitialSpeed(scope.hostId, id, speed)
    return speed
  }

  async listThreads(scope: Scope, cursor: string) {
    return page.parse(await this.dispatch(scope, '/api/threads' + (cursor ? '?cursor=' + encodeURIComponent(cursor) : '')))
  }

  async changes(scope: Scope, since: string, cancelled: AbortSignal) {
    return z.object({ changed: z.boolean(), cursor: z.string().min(1) }).parse(
      await this.dispatch(scope, '/api/changes?idle=1' + (since ? '&since=' + encodeURIComponent(since) : ''), undefined, cancelled))
  }

  async view(scope: Scope, id: string) {
    const v = snapshot.parse(await this.dispatch(scope, remotePath(id) + '?sync=1&viewer=1'))
    if (v.threadId !== id) throw new HubError('PROTOCOL_MISMATCH')
    return this.withSpeedGuard(scope, v)
  }

  withSpeedGuard(scope: Scope, view: ThreadView): ThreadView {
    if (!this.ordinary || view.turns.length || view.truncatedTurns) return view
    const created = this.store.creationFor(scope.hostId, view.threadId)
    if (!created) return view
    const tier = view.controls?.serviceTier
    const actual = tier === undefined ? created.initialSpeed : windowsSpeedOf(tier)
    const allowed = actual === 'standard' || (actual === 'fast' && created.initialSpeed === 'fast')
    return { ...view, requiresStandard: !allowed }
  }

  async history(scope: Scope, id: string, before: string, cursor: string) {
    const query = new URLSearchParams({ before })
    if (cursor) query.set('cursor', cursor)
    return earlier.parse(await this.dispatch(scope, remotePath(id) + '/earlier?' + query))
  }

  async queue(scope: Scope, id: string) {
    if (!this.current(scope).host.features?.queue) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    return queued.parse(await this.dispatch(scope, remotePath(id) + '/queue')).items
  }

  async create(scope: Scope, projectId: string) {
    const project = (await this.projects(scope)).find(p => p.id === projectId)
    if (!project) throw new HubError('PROJECT_NOT_FOUND', 404)
    const result = z.object({ threadId }).safeParse(await this.dispatch(scope, '/api/threads', { cwd: project.cwd }))
    if (!result.success) throw new HubError('RESULT_UNKNOWN', 502)
    return result.data
  }

  async createWindows(scope: Scope, path: string, requestId: string): Promise<CreatedWindowsThread> {
    const cwd = localDrivePath(path)
    if (!cwd) throw new HubError('INVALID_DIRECTORY')
    const { host } = await this.ordinaryAccess(scope, 'message')
    const key = 'create:' + host.hostId
    if (this.writing.has(key)) throw new HubError('REQUEST_IN_PROGRESS', 409)
    if (this.store.outstanding.some(a => a.hostId === host.hostId && a.operation === 'create')) {
      throw new HubError('RESULT_UNKNOWN', 409)
    }
    const track: Tracked = { hostId: host.hostId, deviceId: host.deviceId, threadId: '',
      id: requestId, operation: 'create', status: 'pending', at: Date.now() }
    this.store.begin(track)
    this.writing.add(key)
    try {
      // Codex++ does not deduplicate POSTs. Never retry a lost or malformed receipt.
      let id: string
      try {
        const result = await this.dispatch(scope, '/api/threads', { cwd })
        id = z.object({ threadId }).parse(result).threadId
      } catch (err) {
        const rejected = err instanceof HubError && ['PERMISSION_DENIED', 'DEVICE_REVOKED', 'CERTIFICATE_MISMATCH', 'UNTRUSTED_ENDPOINT'].includes(err.code)
        this.store.finish(track, rejected ? 'rejected' : 'unknown')
        throw rejected ? err : new HubError('RESULT_UNKNOWN', 502)
      }
      this.store.finish(track, 'confirmed', id)
      // Creation and speed are distinct writes. A settings failure must not lose the new ID.
      const speed = host.role === 'full' ? await this.windowsSpeed(scope, id, 'standard').catch(() => null) : null
      return { threadId: id, speed }
    } finally { this.writing.delete(key) }
  }

  async write(scope: Scope, id: string, action: Action) {
    const f = this.current(scope, 'message').host.features!
    const isMessage = 'intent' in action
    if (!(isMessage ? f.messageIntents[action.intent] : f.interrupt)) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
    const path = '/api/hub/v1/threads/' + threadId.parse(id) + (isMessage ? '/messages' : '/interrupt')
    const key = JSON.stringify([scope.hostId, id])
    if (this.ordinary && this.writing.has(key)) throw new HubError('REQUEST_IN_PROGRESS', 409)
    const track: Tracked = {
      id: action.clientRequestId, hostId: scope.hostId, deviceId: scope.deviceId, threadId: id,
      operation: isMessage ? action.intent : 'interrupt', at: Date.now(), status: 'pending',
    }
    this.store.begin(track)
    if (this.ordinary) this.writing.add(key)
    try {
      const receipt = this.ordinary ? await this.writeOrdinary(scope, id, action)
        : verifyReceipt(await this.dispatch(scope, path, action), id, action)
      this.store.finish(track, 'confirmed')
      return receipt
    } catch (err) {
      const unknown = !(err instanceof HubError) || ['RESULT_UNKNOWN', 'REQUEST_IN_PROGRESS'].includes(err.code)
      this.store.finish(track, unknown ? 'unknown' : 'rejected')
      if (unknown) throw new HubError('RESULT_UNKNOWN', 502)
      throw err
    } finally { this.writing.delete(key) }
  }

  private async writeOrdinary(scope: Scope, id: string, action: Action) {
    await this.connect(scope.hostId)
    this.current(scope, 'message')
    const path = remotePath(id)
    const v = await this.view(scope, id)
    if ('intent' in action && v.requiresStandard) throw new HubError('STANDARD_REQUIRED', 409)
    const last = v.turns.at(-1)
    const active = last?.status === 'inProgress' ? last.turnId : undefined
    const busy = v.runtime === 'active' || !!active
    if ('expectedTurnId' in action && active !== action.expectedTurnId) throw new HubError('TURN_MISMATCH', 409)
    if ('intent' in action && action.intent === 'send' && busy) throw new HubError('THREAD_BUSY', 409)
    this.current(scope, 'message')
    const ref = { threadId: id, clientRequestId: action.clientRequestId }
    // Legacy endpoints are current-turn actions, not atomic V1 operations.
    // Never retry or turn a failed queue request into a second /messages call.
    if (!('intent' in action)) {
      await this.dispatch(scope, path + '/interrupt', null)
      return { ...ref, disposition: 'interrupt_requested' }
    }
    if (action.intent === 'queue') {
      await this.dispatch(scope, path + '/queue', { action: 'add', text: action.text })
      this.store.setInitialSpeed(scope.hostId, id, undefined)
      return { ...ref, disposition: 'queue_accepted' }
    }
    const response = await this.dispatch(scope, path + '/messages', { text: action.text })
    const receipt = z.object({ kind: z.enum(['start','steer']) }).safeParse(response)
    if (!receipt.success || receipt.data.kind !== (action.intent === 'steer' ? 'steer' : 'start')) {
      throw new HubError('RESULT_UNKNOWN', 502)
    }
    this.store.setInitialSpeed(scope.hostId, id, undefined)
    return { ...ref, disposition: action.intent === 'steer' ? 'steered' : 'started' }
  }

  async reply(scope: Scope, id: string, key: string, answer: unknown) {
    const { host } = this.current(scope, 'full')
    if (this.replying.has(key)) throw new HubError('REQUEST_IN_PROGRESS', 409)
    this.replying.add(key)
    try {
      if (this.ordinary) await this.connect(scope.hostId)
      const view = await this.view(scope, id)
      const pending = view.requests?.find(row => requestKey(host, id, row) === key)
      if (!pending || pending.params.threadId !== id) throw new HubError('STALE_APPROVAL', 409)
      const path = replyPath(pending)
      const input = pending.method === 'item/tool/requestUserInput'
      const f = this.current(scope, 'full').host.features!
      if (!path || !(input ? f.userInput : f.approval)) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
      let body: object
      if (input) {
        body = z.object({ answers: z.record(z.string(), z.object({ answers: z.array(z.string()) })) }).strict().parse(answer)
      } else if (pending.method === 'mcpServer/elicitation/request') {
        const schema = z.object({ type: z.literal('object'), properties: z.object({}).strict() })
        if (pending.params.mode !== 'form' || !schema.safeParse(pending.params.requestedSchema).success) {
          throw new HubError('UNSUPPORTED_CAPABILITY', 501)
        }
        const { decision } = z.object({ decision: z.enum(['accept', 'decline']) }).parse(answer)
        body = { response: { action: decision, content: decision === 'accept' ? {} : null } }
      } else if (pending.method === 'item/permissions/requestApproval') {
        const { decision } = z.object({ decision: z.enum(['accept','decline']) }).parse(answer)
        const permissions = z.record(z.string(), z.unknown()).safeParse(pending.params.permissions)
        if (!permissions.success) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
        body = { response: { permissions: decision === 'accept' ? permissions.data : {}, scope: 'turn' } }
      } else if (['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(pending.method)) {
        const { decision } = z.object({ decision: z.enum(['accept','decline']) }).parse(answer)
        if (Array.isArray(pending.params.availableDecisions) && !pending.params.availableDecisions.includes(decision)) {
          throw new HubError('UNSUPPORTED_CAPABILITY', 501)
        }
        body = { decision }
      } else throw new HubError('UNSUPPORTED_CAPABILITY', 501)
      await this.dispatch(scope, remotePath(id) + '/requests/' + path, body)
      return { accepted: true }
    } finally { this.replying.delete(key) }
  }
}

// The legacy route parses JSON scalars before treating an ID as a string.
function replyPath(row: Pending) {
  if (typeof row.id === 'number') return Number.isSafeInteger(row.id) ? String(row.id) : null
  if (!/^[a-zA-Z0-9_-]+$/.test(row.id)) return null
  try { JSON.parse(row.id); return null } catch { return row.id }
}
