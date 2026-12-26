import { expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { HubStore } from './store.js'
import { HostManager } from './manager.js'
import { HubError } from './transport.js'
import { directoryKey, localDrivePath } from '../../shared/windows.js'

it('accepts only local drive paths and joins native/extended paths under one project', () => {
  expect(directoryKey('\\\\?\\D:\\Code\\项目')).toBe(directoryKey('d:/code/项目/'))
  for (const path of ['D:relative', 'C:\\..\\foo', '\\\\server\\share', '/home/me', 'file:///C:/', '\\\\.\\pipe\\a', 'C:\\a\n']) {
    expect(localDrivePath(path)).toBe('')
  }
})

it('creates on the paired device, separates speed from creation, and fences duplicate or stale writes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'windows-create-'))
  const deviceId = randomUUID(), threadId = randomUUID(), cwd = 'D:\\Code\\资料 #1'
  const store = new HubStore(dir)
  const sent: unknown[] = []
  let role = 'view', lost = false, failSpeed = false
  store.replace(deviceId, { hostId: deviceId, deviceId, origin: 'https://192.168.1.8:57361',
    name: 'Test', fingerprint: 'a'.repeat(64), token: 'b'.repeat(64) })
  const m = new HostManager(store, async (access, path, body) => {
    expect(access.instanceEpoch).toBeUndefined()
    if (path === '/api/me') return { id: deviceId, role, name: 'Hub', host: 'Test', kind: 'device', connection: 'lan' }
    if (path === '/api/fs/dirs?path=' + encodeURIComponent(cwd)) {
      return { path: cwd, parent: 'D:\\Code', entries: [], truncated: false }
    }
    sent.push([path, body])
    if (lost || failSpeed && path.endsWith('/settings')) throw new HubError('RESULT_UNKNOWN')
    return { threadId, controls: body }
  }, true)
  const connect = async () => {
    const h = await m.connect('win-' + deviceId)
    return { ...h, instanceEpoch: h.instanceEpoch! }
  }
  try {
    const reader = await connect()
    await expect(m.folders(reader, '~')).rejects.toThrow('PERMISSION_DENIED')
    await expect(m.createWindows(reader, cwd, randomUUID())).rejects.toThrow('PERMISSION_DENIED')
    role = 'message'
    const writer = await connect()
    await expect(m.folders(writer, cwd)).resolves.toMatchObject({ path: cwd })
    const first = randomUUID()
    await expect(m.createWindows(writer, cwd, first)).resolves.toEqual({ threadId, speed: null })
    // Windows replied but the downstream browser never received the response.
    const restored = new HubStore(dir)
    expect(restored.outstanding).toMatchObject([{ id: first, threadId, awaitingReceipt: true }])
    await expect(m.createWindows(writer, cwd, randomUUID())).rejects.toThrow('RESULT_UNKNOWN')
    store.acknowledge(writer.hostId, first)
    expect(new HubStore(dir).outstanding).toEqual([])
    await expect(m.createWindows(writer, cwd, first)).rejects.toThrow('DUPLICATE_ACTION')
    await expect(m.windowsSpeed(writer, threadId, 'fast')).rejects.toThrow('PERMISSION_DENIED')
    expect(sent).toEqual([['/api/threads', { cwd }]])
    role = 'full'
    const full = await connect()
    const second = randomUUID()
    await expect(m.createWindows(full, cwd, second)).resolves.toEqual({ threadId, speed: 'standard' })
    store.acknowledge(full.hostId, second)
    await m.windowsSpeed(full, threadId, 'fast')
    expect(sent.slice(1)).toEqual([['/api/threads', { cwd }], ['/api/threads/'+threadId+'/settings', { serviceTier: null }],
      ['/api/threads/'+threadId+'/settings', { serviceTier: 'fast' }]])
    failSpeed = true
    const third = randomUUID()
    await expect(m.createWindows(full, cwd, third)).resolves.toEqual({ threadId, speed: null })
    store.acknowledge(full.hostId, third)
    lost = true
    const id = randomUUID()
    await expect(m.createWindows(full, cwd, id)).rejects.toThrow('RESULT_UNKNOWN')
    await expect(m.createWindows(full, cwd, randomUUID())).rejects.toThrow('RESULT_UNKNOWN')
    store.acknowledge(full.hostId, id)
    await expect(m.createWindows(full, cwd, id)).rejects.toThrow('DUPLICATE_ACTION')
    role = 'view'
    await expect(m.createWindows(full, cwd, randomUUID())).rejects.toThrow('DESKTOP_DISCONNECTED')
    expect(sent).toHaveLength(7)
  } finally { m.close(); rmSync(dir, { recursive: true, force: true }) }
})
