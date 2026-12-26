import { it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HostManager } from './manager.js'
import { HubStore } from './store.js'
import { HubError } from './transport.js'

it('uses the Windows catalog and sends only the selected ID to the original idle conversation', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-options-'))
  const deviceId = randomUUID(), id = randomUUID()
  const model = 'provider/model-x'
  const store = new HubStore(root)
  store.replace(deviceId, { hostId: deviceId, deviceId, origin: 'https://192.168.1.8:57361',
    name: 'Test', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64) })
  const posts: unknown[] = []
  let role = 'message', running = false, removed = false, wrong = false, lost = false
  const base = '/api/threads/' + id
  const m = new HostManager(store, async (access, path, body) => {
    expect(access.instanceEpoch).toBeUndefined()
    if (path === '/api/me') return { id: deviceId, role, name: 'Hub', host: 'Test', kind: 'device', connection: 'lan' }
    if (path === base + '/options') return {
      models: removed ? [] : [{ id: model, label: 'Model X' }, { id: 'gpt-6.3-astra', label: null }],
      current: { model: 'gpt-6.3-astra' }, permissionModes: ['full-access'],
    }
    if (path === base + '?sync=1&viewer=1') return { threadId: id, turns: [], runtime: running ? 'active' : 'idle',
      model: 'old', controls: { model: 'gpt-6.3-astra', serviceTier: null } }
    posts.push([path, body])
    if (lost) throw new HubError('RESULT_UNKNOWN', 502)
    return { threadId: id, model, controls: { model: wrong ? 'different' : model, serviceTier: null } }
  }, true)
  const connect = async () => {
    const h = await m.connect('win-' + deviceId)
    return { ...h, instanceEpoch: h.instanceEpoch! }
  }
  try {
    const read = await connect()
    expect(read.features?.modelSelection).toBe(false)
    await expect(m.windowsModels(read, id)).rejects.toThrow('PERMISSION_DENIED')
    await expect(m.setWindowsModel(read, id, model)).rejects.toThrow('PERMISSION_DENIED')
    role = 'full'
    const full = await connect()
    expect(full.features?.modelSelection).toBe(true)
    expect((await m.view(full,id)).controls?.model).toBe('gpt-6.3-astra')
    expect(await m.windowsModels(full, id)).toEqual({ current: 'gpt-6.3-astra', effort: null,
      models: [{ id: model, label: 'Model X', efforts: [], defaultEffort: null },
        { id:'gpt-6.3-astra', label:'gpt-6.3-astra', efforts: [], defaultEffort: null }] })
    await expect(m.setWindowsModel(full, id, 'local-only')).rejects.toThrow('MODEL_NOT_AVAILABLE')
    removed = true
    await expect(m.setWindowsModel(full, id, model)).rejects.toThrow('MODEL_NOT_AVAILABLE')
    removed = false
    running = true
    await expect(m.setWindowsModel(full, id, model)).rejects.toThrow('THREAD_BUSY')
    expect(posts).toHaveLength(0)
    running = false
    expect(await m.setWindowsModel(full, id, model)).toEqual({ model, serviceTier: null })
    expect(posts).toEqual([[base + '/settings', { model }]])
    wrong = true
    await expect(m.setWindowsModel(full, id, model)).rejects.toThrow('RESULT_UNKNOWN')
    lost = true
    await expect(m.setWindowsModel(full, id, model)).rejects.toThrow('RESULT_UNKNOWN')
    role = 'view'
    await expect(m.setWindowsModel(full, id, model)).rejects.toThrow('DESKTOP_DISCONNECTED')
    expect(posts).toHaveLength(3)
  } finally { m.close(); rmSync(root, {recursive: true, force: true}) }
})

it('uses the active Windows model’s advertised reasoning levels and confirms effort-only writes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'windows-effort-'))
  const deviceId = randomUUID(), id = randomUUID(), model = 'gpt-6.3-astra', other = 'other'
  const store = new HubStore(root)
  store.replace(deviceId, { hostId: deviceId, deviceId, origin: 'https://192.168.1.8:57361',
    name: 'Test', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64) })
  const efforts = ['low','medium','high','xhigh','max','ultra','persistent']
  let active = model, effort: string | null = 'xhigh', busy = false, mismatch = false, role = 'full'
  const posts: unknown[] = []
  const base = '/api/threads/' + id
  const m = new HostManager(store, async (_, path, body) => {
    if (path === '/api/me') return { id: deviceId, role, name: 'Hub', host: 'Test', kind: 'device', connection: 'lan' }
    if (path === base + '/options') return { models: [{ id:model, efforts, defaultEffort:'medium' },
      { id:other, efforts:['low','high'], defaultEffort:'high' }], current: { model:active, effort } }
    if (path === base + '/settings') {
      posts.push(body)
      if (!mismatch) {
        const change = body as { model?: string; effort?: string | null }
        if (change.model) active = change.model
        if (change.effort !== undefined) effort = change.effort
      }
    }
    return { threadId:id, turns:[], runtime:busy ? 'active':'idle', controls: { model:active, effort, serviceTier:null } }
  }, true)
  try {
    const h = await m.connect('win-' + deviceId)
    const scope = { ...h, instanceEpoch:h.instanceEpoch! }
    const options = await m.windowsModels(scope, id)
    expect(options.effort).toBe('xhigh')
    expect(options.models[0].efforts).toEqual(efforts)
    await expect(m.setWindowsModel(scope,id,model,'none')).rejects.toThrow('EFFORT_NOT_AVAILABLE')
    await expect(m.setWindowsModel(scope,id,other,'high')).rejects.toThrow('MODEL_CHANGED')
    busy = true
    await expect(m.setWindowsModel(scope,id,model,'persistent')).rejects.toThrow('THREAD_BUSY')
    busy = false
    expect(posts).toHaveLength(0)
    await m.setWindowsModel(scope,id,model,'ultra')
    await m.setWindowsModel(scope,id,model,'persistent')
    expect((await m.view(scope,id)).controls?.effort).toBe('persistent')
    await m.setWindowsModel(scope,id,model,'ultra')
    await m.setWindowsModel(scope,id,model,'persistent')
    await m.setWindowsModel(scope,id,other)
    expect(posts).toEqual([{effort:'ultra'}, {effort:'persistent'}, {effort:'ultra'}, {effort:'persistent'}, {model:other, effort:'high'}])
    await expect(m.setWindowsModel(scope,id,other,'persistent')).rejects.toThrow('EFFORT_NOT_AVAILABLE')
    mismatch = true
    await expect(m.setWindowsModel(scope,id,other,'low')).rejects.toThrow('RESULT_UNKNOWN')
    role = 'message'
    await expect(m.setWindowsModel(scope,id,other,'low')).rejects.toThrow('DESKTOP_DISCONNECTED')
    expect(posts).toHaveLength(6)
  } finally { m.close(); rmSync(root, {recursive:true,force:true}) }
})
