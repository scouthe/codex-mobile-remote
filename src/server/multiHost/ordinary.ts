import { homedir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { HubStore, type RecordHost } from './store.js'
import { call, channel, HubError, parseOrdinaryLink } from './transport.js'
import type { Host } from '../../shared/hub.js'

const device = z.object({ id: z.string().uuid(), role: z.enum(['view','message','full']), name: z.string() })
const registration = z.object({ token: z.string().regex(/^[0-9a-f]{64}$/i), device, hub: z.never().optional() })
const identity = device.extend({
  kind: z.literal('device'), host: z.string(), connection: z.enum(['lan','tailscale']), hub: z.never().optional(),
})

export async function ordinaryIdentity(record: RecordHost, send = call, signal?: AbortSignal) {
  const response = identity.safeParse(await send(record, '/api/me', undefined, signal))
  if (!response.success || response.data.id !== record.deviceId || response.data.connection !== channel(record.origin)) {
    throw new HubError('IDENTITY_MISMATCH', 403)
  }
  return response.data
}

// Only the explicit ordinary adapter may use these records. The isolated
// verification service never mounts a thread manager or opens a stream.
export class OrdinaryDevices {
  private readonly busy = new Set<string>()
  private readonly verified = new Map<string, { at: number, role: Host['role'] }>()

  constructor(
    readonly store = new HubStore(join(homedir(), '.local', 'share', 'codex-remote', 'ordinary-view')),
    private readonly send = call,
    private readonly identityOnly = true,
  ) {}

  list() {
    return this.store.records.map(({ origin, deviceId, name }) => ({
      origin, deviceId, name, connection: channel(origin), verifiedAt: this.verified.get(deviceId)?.at ?? null,
      role: this.verified.get(deviceId)?.role ?? null,
    }))
  }

  private async check(record: RecordHost) {
    const me = await ordinaryIdentity(record, this.send)
    if (this.identityOnly && me.role !== 'view') throw new HubError('IDENTITY_MISMATCH', 403)
    return me
  }

  async pair(link: string, expected: Host['role'] = 'view') {
    if (this.identityOnly && expected !== 'view') throw new HubError('VIEW_REQUIRED', 403)
    const { code, ...endpoint } = parseOrdinaryLink(link)
    const { origin } = endpoint
    if (this.busy.has(origin) || this.store.records.some(row => row.origin === origin)) {
      throw new HubError('ALREADY_PAIRED', 409)
    }
    this.busy.add(origin)
    try {
      const response = registration.safeParse(await this.send(endpoint, '/api/pair', {
        code, name: `Codex Remote · Ubuntu (${expected})`,
      }))
      if (!response.success || response.data.device.role !== expected) throw new HubError('VIEW_REQUIRED', 403)
      const { token, device: { id } } = response.data
      // The local registry key is NOT a server-provided Hub hostId.
      const record = { ...endpoint, hostId: id, deviceId: id, name: '', token }
      try {
        const me = await this.check(record)
        if (me.role !== expected) throw new HubError('IDENTITY_MISMATCH', 403)
        record.name = me.host || origin
      } catch {
        throw new HubError('PAIR_NOT_VERIFIED', 403)
      }
      if (this.store.records.some(row => row.deviceId === id)) throw new HubError('IDENTITY_MISMATCH', 403)
      this.store.replace(id, record)
      this.verified.set(id, { at: Date.now(), role: expected })
    } finally {
      this.busy.delete(origin)
    }
  }

  async verify(id: string) {
    const record = this.store.records.find(r => r.deviceId === id)
    if (!record) throw new HubError('HOST_NOT_FOUND', 404)
    if (this.busy.has(record.origin)) throw new HubError('REQUEST_IN_PROGRESS', 409)
    this.busy.add(record.origin)
    this.verified.delete(id)
    try {
      const me = await this.check(record)
      this.verified.set(id, { at: Date.now(), role: me.role })
    } catch (err) {
      if (err instanceof HubError && ['DEVICE_REVOKED', 'IDENTITY_MISMATCH'].includes(err.code)) this.store.replace(id)
      throw err
    } finally { this.busy.delete(record.origin) }
  }

  remove(id: string) {
    const record = this.store.records.find(r => r.deviceId === id)
    if (!record) throw new HubError('HOST_NOT_FOUND', 404)
    if (this.busy.has(record.origin)) throw new HubError('REQUEST_IN_PROGRESS', 409)
    this.store.replace(id)
    this.verified.delete(id)
  }
}
