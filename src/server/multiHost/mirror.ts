import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { WebSocket, WebSocketServer } from 'ws'
import { type HostManager, type Scope } from './manager.js'
import { HubError, openStream } from './transport.js'
import { mirrorCommand, mirrorEvent, type MirrorInput } from './mirrorProtocol.js'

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
  let ended = false, control = false, modeRevision = 0
  let sentFrame = false, rendered = false
  let inputTimer: NodeJS.Timeout | undefined
  let flushing = false
  const pending: MirrorInput[] = []
  function stopInput() {
    control = false
    modeRevision++
    pending.length = 0
    clearTimeout(inputTimer)
    inputTimer = undefined
  }
  let alive = true
  function end(code = 4000) {
    if (ended) return
    ended = true
    stopInput()
    clearInterval(timer)
    clearInterval(roleTimer)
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
  let lastVerified = Date.now()
  async function refresh() {
    const deadline = setTimeout(revoke, 2000)
    try {
      await manager.connect(scope.hostId)
      manager.current(scope, 'full')
      lastVerified = Date.now()
    } finally { clearTimeout(deadline) }
  }
  // Recheck the device after receiving each short input batch, not once per
  // mouse/key event. Never replay delayed input after a mode change or timeout.
  function scheduleFlush() {
    if (ended || flushing || inputTimer || !pending.length) return
    inputTimer = setTimeout(() => {
      inputTimer = undefined
      const batch = pending.splice(0)
      const revision = modeRevision
      flushing = true
      void refresh().then(() => {
        if (!valid() || !control || revision !== modeRevision) return
        if (upstream.readyState !== WebSocket.OPEN || upstream.bufferedAmount > 128 * 1024) return end()
        for (const input of batch) upstream.send(JSON.stringify(input))
      }).catch(revoke).finally(() => {
        flushing = false
        scheduleFlush()
      })
    }, 40)
  }
  let checking = false
  const roleTimer = setInterval(() => {
    if (!valid() || checking || flushing || Date.now() - lastVerified < 900) return
    checking = true
    void refresh().catch(revoke).finally(() => { checking = false })
  }, 1000)
  const timer = setInterval(() => {
    if (!valid() || !alive) return end()
    alive = false
    client.ping()
    if (upstream.readyState === WebSocket.OPEN) upstream.ping()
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
    const msg = mirrorCommand(buf.toString(), rendered && control)
    if (!msg || upstream.bufferedAmount > 128 * 1024) return end(4002)
    if (msg.type === 'control') {
      stopInput()
      const revision = modeRevision
      if (!msg.enabled) return client.send('{"type":"control","enabled":false}')
      if (!rendered) return end(4002)
      void refresh().then(() => {
        if (!valid() || revision !== modeRevision) return
        control = true
        client.send('{"type":"control","enabled":true}')
      }).catch(revoke)
      return
    }
    if (msg.type === 'frameAck' && sentFrame) rendered = true
    if (msg.type === 'start' || msg.type === 'frameAck') return upstream.send(JSON.stringify(msg))
    if (pending.length >= 64) return end(4002)
    pending.push(msg)
    scheduleFlush()
  })
  upstream.on('message', (buf, binary) => {
    if (!valid() || client.bufferedAmount > 4 << 20) return end()
    if (binary) {
      if (!Buffer.isBuffer(buf) || buf.length > 8 << 20 || buf[0] !== 0xff || buf[1] !== 0xd8) return end(4002)
      sentFrame = true
      client.send(buf, { binary: true })
      return
    }
    const event = mirrorEvent(buf.toString())
    if (!event) return end(4002)
    client.send(JSON.stringify(event))
    if (event.type === 'visibility' && !event.visible) return end(4004)
    if (event.type === 'revoked') manager.invalidate(connection, 'DEVICE_REVOKED')
    if (['closed','error','revoked'].includes(event.type)) end()
  })
}
