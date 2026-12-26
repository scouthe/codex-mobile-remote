import { afterEach, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { createServer } from 'node:https'
import { createServer as createHttpServer } from 'node:http'
import { createHubBridge } from './routes.js'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocket, WebSocketServer } from 'ws'
import { OrdinaryDevices } from './ordinary.js'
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

function testCertificate() {
  const pem = execFileSync('openssl', ['req','-x509','-newkey','ec','-pkeyopt','ec_paramgen_curve:P-256',
    '-nodes','-keyout','-','-subj','/CN=localhost','-days','1'], { stdio: ['ignore','pipe','ignore'] })
  const cert = pem.toString().slice(pem.indexOf('-----BEGIN CERTIFICATE-----'))
  const fingerprint = new X509Certificate(cert).fingerprint256.replace(/:/g,'').toLowerCase()
  return { pem, cert, fingerprint }
}

it('pins the certificate before sending HTTP or WebSocket headers', async () => {
  const { pem, cert, fingerprint } = testCertificate()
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

it('reconnects a saved device and delivers only validated responses through the actual HTTP/SSE bridge', async () => {
  const { pem, cert, fingerprint } = testCertificate()
  const received: string[] = []
  const auth = { hasPassword: () => true, isRequestAuthorized: () => true }
  const remote = createServer({ cert, key: pem }, (req,res) => {
    const path = req.url!
    if (req.headers.authorization !== 'Bearer private-fixture') return res.writeHead(401).end()
    if (path.startsWith('/api/hub/v1/threads/') && req.headers['x-hub-instance-epoch'] !== instanceEpoch) {
      return res.writeHead(409).end()
    }
    received.push(path)
    if (path === '/api/me') res.end(JSON.stringify(f.me_message))
    else if (path === '/api/hub/v1/capabilities') res.end(JSON.stringify(f.ready))
    else if (path.endsWith('/interrupt')) res.end(JSON.stringify(f.interruptAccepted))
    else res.writeHead(404).end()
  })
  const wss = new WebSocketServer({ server: remote })
  let handshake: unknown
  const acks: number[] = []
  wss.on('connection',(ws, req) => {
    handshake = [req.headers.authorization, req.headers['x-hub-instance-epoch'], req.url]
    ws.on('message', data => {
      const { ack } = JSON.parse(data.toString())
      acks.push(ack)
      if (ack === 1) ws.send(JSON.stringify(f.delta2))
    })
    ws.send(JSON.stringify(f.view1))
  })
  remote.listen(0, '127.0.0.1')
  await once(remote, 'listening')
  const address = remote.address()
  if (!address || typeof address === 'string') throw Error()
  const db = storage()
  db.replace(hostId, { hostId, deviceId, name: 'Test', token: 'private-fixture', fingerprint, origin: 'https://127.0.0.1:' + address.port })
  const hub = createHubBridge(auth, db)
  const server = createHttpServer((req,res) => hub.middleware(req,res,()=>res.writeHead(404).end()))
  server.listen(0, '127.0.0.1')
  await once(server,'listening')
  const local = server.address()
  if (!local || typeof local === 'string') throw Error()
  const url = 'http://127.0.0.1:' + local.port + '/hub-api/'
  const post = (op: string, fields = {}) => fetch(url + 'call', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ op, hostId, ...fields }),
  })
  try {
    auth.hasPassword = () => false
    expect((await post('list')).status).toBe(403)
    auth.hasPassword = () => true
    auth.isRequestAuthorized = () => false
    expect((await post('connect')).status).toBe(401)
    expect(received).toEqual([])
    auth.isRequestAuthorized = () => true
    const host = await (await post('connect')).json()
    expect(host.state).toBe('online')
    expect(JSON.stringify(host)).not.toContain('private-fixture')
    const events = await fetch(url+'events?'+new URLSearchParams({ ...scope, threadId:id }))
    const reader = events.body!.getReader()
    const { value } = await reader.read()
    expect(new TextDecoder().decode(value)).toContain('已完成。')
    expect(acks).toEqual([1,2])
    expect(handshake).toEqual(['Bearer private-fixture', instanceEpoch, '/api/threads/'+id+'/stream?sync=1&resume=1'])
    await reader.cancel()
    const result = await post('interrupt', { ...scope, threadId: id, action: f.interrupt })
    expect(await result.json()).toEqual(f.interruptAccepted.data)
  } finally {
    hub.dispose()
    for (const ws of wss.clients) ws.terminate()
    wss.close()
    remote.close()
    server.closeAllConnections()
    server.close()
  }
})

it('gates the ordinary mirror by origin, login, epoch, full role and explicit input mode', async () => {
  const { pem, cert, fingerprint } = testCertificate()
  let role = 'full', authorized = true
  const remote = createServer({ cert, key: pem }, (req, res) => {
    if (req.url !== '/api/me' || req.headers.authorization !== 'Bearer test') return res.writeHead(401).end()
    res.end(JSON.stringify({ ok: true, data: { kind: 'device', id: deviceId, role, name: 'Test', host: 'Win', connection: 'lan' } }))
  })
  const upstream = new WebSocketServer({ server: remote })
  const received: string[] = []
  upstream.on('connection', (ws, req) => {
    expect(req.url).toBe('/api/mirror')
    expect(req.headers.authorization).toBe('Bearer test')
    ws.on('message', data => {
      const msg = JSON.parse(data.toString())
      received.push(msg.type)
      if (msg.type === 'start') ws.send(Buffer.from([255,216,255,217]))
      if (msg.type === 'text') ws.send('{"type":"visibility","visible":true}')
    })
    ws.send('{"type":"ready"}')
  })
  remote.listen(0,'127.0.0.1')
  await once(remote, 'listening')
  const a = remote.address()
  if (!a || typeof a === 'string') throw Error()
  const devices = new OrdinaryDevices(storage(), undefined, false)
  devices.store.replace(deviceId, { hostId: deviceId, deviceId, name: 'Win', origin: 'https://127.0.0.1:' + a.port,
    token: 'test', fingerprint })
  const hub = createHubBridge({ hasPassword: () => true, isRequestAuthorized: () => authorized }, storage(), { devices })
  const server = createHttpServer((req,res) => hub.middleware(req,res,()=>res.writeHead(404).end()))
  server.on('upgrade', hub.upgrade)
  server.listen(0,'127.0.0.1')
  await once(server, 'listening')
  const local = server.address()
  if (!local || typeof local === 'string') throw Error()
  const origin = 'http://127.0.0.1:' + local.port
  const connect = async () => {
    const host = await (await fetch(origin + '/hub-api/call', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'connect', hostId: 'win-' + deviceId }),
    })).json()
    return origin.replace('http:', 'ws:') + '/hub-api/mirror?' + new URLSearchParams({
      hostId: host.hostId, deviceId, instanceEpoch: host.instanceEpoch,
    })
  }
  try {
    const url = await connect()
    const deny = async (url: string, source = origin) => {
      const [error] = await once(new WebSocket(url, { origin: source }), 'error')
      expect(error.message).toContain('403')
    }
    await deny(url, 'https://example.org')
    authorized = false
    await deny(url)
    authorized = true
    const view = new WebSocket(url, { origin })
    await once(view, 'message')
    view.send('{"type":"text","text":"blocked"}')
    expect((await once(view, 'close'))[0]).toBe(4002)
    expect(received).toEqual([])
    const operate = async () => {
      const ws = new WebSocket(url, { origin })
      await once(ws, 'message')
      ws.send('{"type":"start","width":800,"height":400,"acks":true,"lowPower":false}')
      expect((await once(ws, 'message'))[1]).toBe(true)
      ws.send('{"type":"frameAck"}')
      ws.send('{"type":"control","enabled":true}')
      expect(JSON.parse(String((await once(ws,'message'))[0]))).toEqual({ type:'control', enabled:true })
      return ws
    }
    const ws = await operate()
    ws.send('{"type":"text","text":"中文测试"}')
    await once(ws,'message')
    expect(received).toEqual(['start','frameAck','text'])
    const hidden = once(ws, 'close')
    ws.send('{"type":"text","text":"must be discarded"}')
    for (const peer of upstream.clients) peer.send('{"type":"visibility","visible":false}')
    expect((await hidden)[0]).toBe(4004)
    expect(received).toEqual(['start','frameAck','text'])
    const controlled = await operate()
    role = 'message'
    const closed = once(controlled, 'close')
    controlled.send('{"type":"text","text":"after downgrade"}')
    expect((await closed)[0]).toBe(4003)
    expect(received.filter(t => t === 'text')).toHaveLength(1)
    const downgraded = await connect()
    await deny(url)
    await deny(downgraded)
  } finally {
    hub.dispose()
    for (const socket of upstream.clients) socket.terminate()
    upstream.close(); remote.close()
    server.closeAllConnections(); server.close()
  }
})

it('checks pending approvals against the exact authenticated device, epoch, request type and current role', async () => {
  let role = 'full'
  let revoked = false
  const calls: string[] = []
  const m = new HostManager(storage(), async (_access, path) => {
    if (revoked) throw new HubError('DEVICE_REVOKED', 401)
    if (path === '/api/pair') return f.paired.data
    if (path === '/api/me') return { ...f.me_message.data, role }
    if (path.endsWith('/capabilities')) return f.ready.data
    if (path.includes('/requests/')) { calls.push(path); return {} }
    return f.typedIds.view
  })
  const h = await m.pair(link, '')
  const [numeric, string] = snapshot.parse(f.typedIds.view).requests!.map(r => requestKey(h,id,r))
  const decline = { decision: 'decline' }
  await expect(m.reply(scope,id,string,decline)).rejects.toThrow('UNSUPPORTED_CAPABILITY')
  await expect(m.reply({ ...scope, deviceId: instanceEpoch },id,numeric,decline)).rejects.toThrow('DESKTOP_DISCONNECTED')
  await expect(m.reply(scope,id,numeric,decline)).resolves.toEqual({ accepted: true })
  const before = m.current(scope)
  role = 'view'
  await m.connect(hostId)
  expect(before.stop.signal.aborted).toBe(true)
  await expect(m.reply(scope,id,numeric,decline)).rejects.toThrow('PERMISSION_DENIED')
  expect(calls).toEqual(['/api/threads/' + id + '/requests/3'])
  revoked = true
  await expect(m.connect(hostId)).rejects.toThrow('DEVICE_REVOKED')
  expect(m.store.records[0].token).toBe('')
  expect(m.list()[0].state).toBe('revoked')
})
