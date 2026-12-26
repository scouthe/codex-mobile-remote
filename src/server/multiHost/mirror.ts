import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { type HostManager, type Scope } from './manager.js'
import { HubError, openStream } from './transport.js'
import { mirrorCommand, mirrorEvent } from './mirrorProtocol.js'

export function createMirrorGateway() {
  const sockets = new WebSocketServer({ noServer: true, perMessageDeflate: false, maxPayload: 64 * 1024 })
  const active = new Set<string>()

  function upgrade(req: IncomingMessage, socket: Duplex, head: Buffer, manager: HostManager, scope: Scope, authorized: () => boolean) {
    const reject = () => socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    if (!manager.ordinary || !authorized()) return reject()
    try { manager.current(scope, 'full') } catch { return reject() }
    sockets.handleUpgrade(req, socket, head, client => {
      client.on('error', () => client.terminate())
      if (active.has(scope.hostId)) return client.close(4009, 'BUSY')
      active.add(scope.hostId)
      client.once('close', () => active.delete(scope.hostId))
      void startMirror(client, manager, scope, authorized).catch(() => client.close(4003, 'UNAVAILABLE'))
    })
  }
  return {
    upgrade,
    close() {
      for (const client of sockets.clients) client.terminate()
      sockets.close()
    },
  }
}

async function startMirror(client: WebSocket, manager: HostManager, scope: Scope, authorized: () => boolean) {
  await manager.connect(scope.hostId)
  const connection = manager.current(scope, 'full')
  if (client.readyState !== WebSocket.OPEN || !authorized()) return client.close(4003)
  const upstream = openStream(connection.record, '/api/mirror')
  let ended = false, control = false, checking = false, modeRevision = 0
  let alive = true
  function end(code = 4000) {
    if (ended) return
    ended = true
    clearInterval(timer)
    connection.stop.signal.removeEventListener('abort', revoke)
    upstream.terminate()
    if (client.readyState === WebSocket.OPEN) client.close(code)
  }
  function revoke() { end(4003) }
  function valid() {
    if (ended || !authorized() || connection.stop.signal.aborted || client.readyState !== WebSocket.OPEN) {
      revoke()
      return false
    }
    return true
  }
  async function refresh() {
    await manager.connect(scope.hostId)
    manager.current(scope, 'full')
  }
  const timer = setInterval(() => {
    if (!valid() || !alive) return end()
    alive = false
    client.ping()
    if (upstream.readyState === WebSocket.OPEN) upstream.ping()
    if (!checking) {
      checking = true
      void refresh().catch(revoke).finally(() => { checking = false })
    }
  }, 5000)
  connection.stop.signal.addEventListener('abort', revoke, { once: true })
  client.on('pong', () => { alive = true })
  client.once('close', () => end())
  upstream.once('close', () => end())
  upstream.once('error', err => {
    if (err instanceof HubError) manager.invalidate(connection, err.code)
    end()
  })
  client.on('message', (buf, binary) => {
    if (!valid() || binary || upstream.readyState !== WebSocket.OPEN) return end(4002)
    const msg = mirrorCommand(buf.toString(), control)
    if (!msg || upstream.bufferedAmount > 128 * 1024) return end(4002)
    if (msg.type === 'control') {
      const revision = ++modeRevision
      control = false
      if (!msg.enabled) return client.send('{"type":"control","enabled":false}')
      void refresh().then(() => {
        if (!valid() || revision !== modeRevision) return
        control = true
        client.send('{"type":"control","enabled":true}')
      }).catch(revoke)
      return
    }
    upstream.send(JSON.stringify(msg))
  })
  upstream.on('message', (buf, binary) => {
    if (!valid() || client.bufferedAmount > 4 << 20) return end()
    if (binary) {
      if (!Buffer.isBuffer(buf) || buf.length > 8 << 20 || buf[0] !== 0xff || buf[1] !== 0xd8) return end(4002)
      client.send(buf, { binary: true })
      return
    }
    const event = mirrorEvent(buf.toString())
    if (!event) return end(4002)
    client.send(JSON.stringify(event))
    if (event.type === 'revoked') manager.invalidate(connection, 'DEVICE_REVOKED')
    if (['closed','error','revoked'].includes(event.type)) end()
  })
}
