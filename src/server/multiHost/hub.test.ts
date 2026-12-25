import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { createServer } from 'node:https'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer } from 'ws'
import { interrupt, message, projects, requestKey, snapshot, threadKey } from '../../shared/hub.js'
import { call, HubError, openStream, parsePairLink } from './transport.js'
import { HostManager, verifyReceipt } from './manager.js'
import { mergeFrame } from './frames.js'
import { HubStore } from './store.js'
import f from './hub.fixture.json' // Selected wire examples: frozen V1 e7c4ba9

const { hostId, deviceId, instanceEpoch } = f.ready.data
const scope = { hostId, deviceId, instanceEpoch }
const id = f.view1.view.threadId
const link = `https://100.64.10.1:57361/#hub=1&hostId=${hostId}&pair=TEST2345&fp=${'a'.repeat(64)}`
const temps: string[] = []
function storage() {
  const dir = mkdtempSync(join(tmpdir(), 'hub-test-'))
  temps.push(dir)
  return new HubStore(dir)
}
afterEach(() => { for (const path of temps.splice(0)) rmSync(path, { recursive: true, force: true }) })

it('rejects ambiguous pairing links, ordinary devices and internet endpoints', () => {
  expect(parsePairLink(link).hostId).toBe(hostId)
  for (const bad of ['http:', 'user@', '127.0.0.1', '8.8.8.8', '169.254.169.254']) {
    expect(() => parsePairLink(link.replace('100.64.10.1', bad))).toThrow()
  }
  expect(() => parsePairLink(link.replace('https:', 'http:'))).toThrow()
  expect(() => parsePairLink(link.replace('hub=1', 'hub=0'))).toThrow()
  expect(() => parsePairLink(link + '&fp=bad')).toThrow()
})

it('pins the certificate before sending HTTP or WebSocket headers', async () => {
  const pem = execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-nodes','-keyout','-','-subj','/CN=localhost','-days','1'], { stdio: ['ignore','pipe','ignore'] })
  const cert = pem.toString().slice(pem.indexOf('-----BEGIN CERTIFICATE-----'))
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':','').toLowerCase()
  const seen: string[] = []
  const server = createServer({ cert, key: pem }, (req, res) => {
    seen.push(req.headers.authorization || '')
    res.end(JSON.stringify({ ok: true, data: 42 }))
  })
  const wss = new WebSocketServer({ server })
  wss.on('connection', (ws, req) => { seen.push(req.headers.authorization || ''); ws.close() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  if (!address || typeof address === 'string') throw Error()
  const good = { origin: 'https://127.0.0.1:' + address.port, token: 'fixture', fingerprint }
  const bad = { ...good, fingerprint: '0'.repeat(64) }
  try {
    await expect(call(bad, '/api/pair', {})).rejects.toThrow('CERTIFICATE_MISMATCH')
    const rejected = openStream(bad, '/stream')
    await once(rejected, 'error')
    expect(seen).toEqual([])
    await expect(call(good, '/api/me')).resolves.toBe(42)
    await once(openStream(good, '/stream'), 'close')
    expect(seen).toEqual(['Bearer fixture', 'Bearer fixture'])
  } finally { wss.close(); server.close() }
})

it('validates wire identity, not just the chosen display name', async () => {
  const store = storage()
  const m = new HostManager(store, async (_, path) => path === '/api/pair' ? f.paired.data
    : path === '/api/me' ? f.me_message.data : f.differentDevice.data)
  await expect(m.pair(link, '')).rejects.toThrow('BINDING_MISMATCH')
  expect(store.records).toHaveLength(0)
})

it('rejects wrong targets, duplicate projects and ambiguous input', () => {
  expect(message.safeParse({ ...f.steer, expectedTurnId: undefined }).success).toBe(false)
  expect(message.safeParse({ ...f.queue, expectedTurnId: null }).success).toBe(false)
  expect(projects.safeParse(f.duplicateProjectId.data).success).toBe(false)
  expect(() => verifyReceipt(f.interruptWrongReceipt.data, id, interrupt.parse(f.interrupt))).toThrow('RESULT_UNKNOWN')
})

it('merges append into turns[keep], drops gaps and permits same-prefix recovery only on reconnect', () => {
  const first = mergeFrame(id, undefined, f.view1, true)
  const second = mergeFrame(id, first, f.delta2, false)
  const last = mergeFrame(id, second, f.delta3, true)
  expect(last.view.turns[1].items[0].text).toBe('已完成。✅')
  expect(() => mergeFrame(id, first, f.gap, false)).toThrow('STREAM_GAP')
  expect(() => mergeFrame(id, first, f.rebase, false)).toThrow('STREAM_GAP')
  expect(mergeFrame(id, first, f.rebase, true).view.turns[1].items[0].text).toBe('已替换。')
})

it('persists only verified devices, fences old epochs and never resends an uncertain action', async () => {
  const store = storage()
  let caps: unknown = f.ready.data
  const writes: string[] = []
  const m = new HostManager(store, async (access, path, body) => {
    if (path === '/api/pair') return f.paired.data
    if (path === '/api/me') return f.me_message.data
    if (path === '/api/hub/v1/capabilities') return caps
    expect(access.instanceEpoch).toBe(instanceEpoch)
    if (body) writes.push(path)
    if (path.endsWith('/messages')) throw new HubError('RESULT_UNKNOWN', 502)
    return f.interruptAccepted.data
  })
  const host = await m.pair(link, '')
  expect(JSON.stringify(host)).not.toContain(f.paired.data.token)
  const file = readFileSync(join(temps[0], 'registry.bin'))
  expect(file.includes(f.paired.data.token)).toBe(false)
  expect(new HubStore(temps[0]).records).toEqual(store.records)
  const old = m.current(scope)
  const ids = snapshot.parse(f.typedIds.view).requests!
  expect(requestKey(host, id, ids[0])).not.toEqual(requestKey(host, id, ids[1]))
  expect(threadKey(host,id)).not.toBe(threadKey({ ...scope, hostId: deviceId }, id))
  await expect(m.write(scope, id, message.parse(f.queue))).rejects.toThrow('RESULT_UNKNOWN')
  const stop = interrupt.parse(f.interrupt)
  expect((await m.write(scope, id, stop)).disposition).toBe('interrupt_requested')
  await expect(m.write(scope, id, { ...stop, clientRequestId: f.queue.clientRequestId })).rejects.toThrow('DUPLICATE_ACTION')
  caps = f.strictOff.data
  expect((await m.connect(hostId)).state).toBe('suspended')
  expect(old.stop.signal.aborted).toBe(true)
  caps = f.newEpoch.data
  await m.connect(hostId)
  await expect(m.write(scope, id, stop)).rejects.toThrow('DESKTOP_DISCONNECTED')
  expect(writes).toEqual(['/api/hub/v1/threads/' + id + '/messages', '/api/hub/v1/threads/' + id + '/interrupt'])
  expect(new HubStore(temps[0]).actions.map(a => a.status)).toEqual(['unknown','confirmed'])
})
