import { it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostManager } from './manager.js'
import { HubStore } from './store.js'
import { requestKey } from '../../shared/hubKeys.js'
import { HubError } from './transport.js'

it('uses the original thread and Windows queue, rechecks roles, and never retries a lost write', async () => {
  const folder = mkdtempSync(join(tmpdir(), 'ordinary-session-'))
  try {
    const deviceId = randomUUID(), id = randomUUID(), store = new HubStore(folder)
    store.replace(deviceId, { hostId: deviceId, deviceId, origin: 'https://192.168.1.10:57361',
      name: 'Test', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64) })
    let role = 'view', active = false, lost = false
    const posts: unknown[] = []
    const pending = { id: 3, method: 'item/fileChange/requestApproval', params: { threadId: id } }
    const t = '/api/threads/' + id
    const m = new HostManager(store, async (access, path, body) => {
      expect(access.instanceEpoch).toBeUndefined()
      expect(path).not.toContain('/hub/v1')
      if (path === '/api/me') return { id: deviceId, role, name: 'Hub', host: 'Test', kind: 'device', connection: 'lan' }
      if (path === t + '?sync=1&viewer=1') return { threadId: id, requests: [pending],
        turns: [{ turnId: 'A', status: active ? 'inProgress' : 'completed', items: [] }] }
      posts.push([path, body])
      if (lost) throw new HubError('RESULT_UNKNOWN',502)
      return { kind: active ? 'steer' : 'start' }
    }, true)
    const connect = async () => {
      const h = await m.connect('win-' + deviceId)
      return { ...h, instanceEpoch: h.instanceEpoch! }
    }
    const readonly = await connect()
    const send = { intent: 'send' as const, text: 'continue', clientRequestId: randomUUID() }
    await expect(m.write(readonly,id,send)).rejects.toThrow('PERMISSION_DENIED')
    role = 'message'
    const writable = await connect()
    await expect(m.view(readonly,id)).rejects.toThrow('DESKTOP_DISCONNECTED')
    await m.write(writable,id,send)
    active = true
    await m.write(writable,id,{ intent: 'queue', text: 'later', clientRequestId: randomUUID() })
    await m.write(writable,id,{ intent: 'steer', text: 'now', expectedTurnId: 'A', clientRequestId: randomUUID() })
    await expect(m.write(writable,id,{ expectedTurnId: 'B', clientRequestId: randomUUID() })).rejects.toThrow('TURN_MISMATCH')
    await m.write(writable,id,{ expectedTurnId: 'A', clientRequestId: randomUUID() })
    role = 'full'
    const full = await connect()
    await m.reply(full,id,requestKey(full,id,pending),{ decision: 'decline' })
    expect(posts).toEqual([
      [t+'/messages',{text:'continue'}],[t+'/queue',{action:'add',text:'later'}],
      [t+'/messages',{text:'now'}],[t+'/interrupt',null],[t+'/requests/3',{decision:'decline'}],
    ])
    lost = true
    const action = { ...send, intent: 'queue' as const, clientRequestId: randomUUID() }
    await expect(m.write(full,id,action)).rejects.toThrow('RESULT_UNKNOWN')
    await expect(m.write(full,id,action)).rejects.toThrow('DUPLICATE_ACTION')
    expect(posts).toHaveLength(6)
    m.close()
  } finally { rmSync(folder, { recursive: true, force: true }) }
})
