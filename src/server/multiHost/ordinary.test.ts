import { afterEach, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createServer } from 'node:http'
import { once } from 'node:events'
import type { IncomingMessage } from 'node:http'
import { createAuthSession } from '../authMiddleware.js'
import { createHubBridge } from './routes.js'
import { HubStore } from './store.js'
import { OrdinaryDevices } from './ordinary.js'
import { parseOrdinaryLink, parsePairLink } from './transport.js'

const link = 'https://192.168.1.10:57361/#pair=TEST2345&fp=' + 'a'.repeat(64)
const token = 'b'.repeat(64)
const device = { id: 'aaaaaaaa-aaaa-4aaa-baaa-aaaaaaaaaaaa', name: 'Test', role: 'view' }
const me = { ...device, kind: 'device', host: 'Office', connection: 'lan' }
const folders: string[] = []
function storage() {
  const dir = mkdtempSync(join(tmpdir(), 'pair-test-'))
  folders.push(dir)
  return new HubStore(dir)
}
afterEach(() => { for (const d of folders.splice(0)) rmSync(d, { recursive: true, force: true }) })

it('never auto-detects a protocol, follows alt hosts or accepts token links', () => {
  expect(() => parsePairLink(link)).toThrow()
  expect(parseOrdinaryLink(link + '&alt=100.64.0.2').origin).toEqual('https://192.168.1.10:57361')
  for (const suffix of ['&hub=1', '&hostId=x', '&token=x', '&pair=TEST2222', '&fp=abc']) {
    expect(() => parseOrdinaryLink(link + suffix)).toThrow()
  }
})

it.each([{ role: 'full' }, { role: 'message' }, { id: '00000000-0000-4000-8000-000000000001' },
  { kind: 'master' }, { connection: 'tailscale' }, { hub: {} }])('rejects /me mismatch %j', async diff => {
  const db = storage()
  const rows = new OrdinaryDevices(db, async (_, path) => path === '/api/pair' ? { token, device } : { ...me, ...diff })
  await expect(rows.pair(link)).rejects.toThrow('PAIR_NOT_VERIFIED')
  expect(db.records).toEqual([])
})

it('refuses a higher role at registration and after an explicit recheck', async () => {
  const db = storage()
  let role = 'full'
  const rows = new OrdinaryDevices(db, async (_, path) =>
    path === '/api/pair' ? { token, device: { ...device, role } } : { ...me, role })
  await expect(rows.pair(link)).rejects.toThrow('VIEW_REQUIRED')
  role = 'view'
  await rows.pair(link)
  role = 'message'
  await expect(rows.verify(device.id)).rejects.toThrow('IDENTITY_MISMATCH')
  expect(db.records).toHaveLength(0)
})

it('requires a separate signed-in session even from localhost and Tailscale', () => {
  const auth = createAuthSession({ password: 'fixture-pass', isolated: true })
  for (const remoteAddress of ['127.0.0.1', '100.64.0.2']) {
    const req = { socket: { remoteAddress }, headers: { host: 'localhost', cookie: 'portal_session=fixture' } }
    expect(auth.isRequestAuthorized(req as IncomingMessage)).toBe(false)
  }
})

it('only calls pair and me, persists privately, and refuses Hub reads and writes', async () => {
  const db = storage()
  const seen: string[] = []
  const devices = new OrdinaryDevices(db, async (access, path, body) => {
    seen.push(path)
    expect(access.instanceEpoch).toBeUndefined()
    if (path === '/api/pair') {
      expect(body).toEqual({ code: 'TEST2345', name: expect.any(String) })
      expect(access.token).toBeUndefined()
      return { token, device }
    }
    expect(access.token).toBe(token)
    expect(body).toBeUndefined()
    return { ...me, connection: 'tailscale' }
  })
  const bridge = createHubBridge({ hasPassword: () => true, isRequestAuthorized: () => true }, undefined,
    { ordinaryOnly: true, devices })
  const server = createServer((req,res) => bridge.middleware(req,res,() => res.end()))
  server.listen(0,'127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const post = (body: object, path = 'ordinary') => fetch('http://127.0.0.1:' + address.port + '/hub-api/' + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  })
  try {
    const result = await post({ op: 'pair', link: link.replace('192.168.1.10','100.64.0.1') })
    expect(result.status).toBe(200)
    expect(await result.text()).not.toContain(token)
    expect(new HubStore(folders[0]).records[0].token).toBe(token)
    expect((await post({ op: 'list' })).status).toBe(200)
    expect((await post({ op: 'listThreads' })).status).toBe(400)
    expect((await post({ op: 'message' }, 'call')).status).toBe(403)
    expect(seen).toEqual(['/api/pair', '/api/me'])
    expect((await post({ op: 'verify', deviceId: device.id })).status).toBe(200)
    expect(seen).toEqual(['/api/pair', '/api/me', '/api/me'])
  } finally { server.closeAllConnections(); server.close() }
})
