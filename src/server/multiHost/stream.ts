import type { ServerResponse } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import { WebSocket } from 'ws'
import { type HostManager, type Scope, remotePath } from './manager.js'
import { HubError, openStream } from './transport.js'
import { mergeFrame, type Baseline } from './frames.js'

/** One downstream subscription owns one cursor. Never resume across a new binding/epoch. */
export async function streamThread(manager: HostManager, scope: Scope, id: string, res: ServerResponse, authorized: () => boolean) {
  const connection = manager.current(scope)
  if (!connection.host.features?.stream) throw new HubError('UNSUPPORTED_CAPABILITY', 501)
  const stop = new AbortController()
  const cancel = () => stop.abort()
  connection.stop.signal.addEventListener('abort', cancel)
  res.once('close', cancel)
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', 'X-Accel-Buffering': 'no' })
  res.flushHeaders()
  let base: Baseline | undefined
  let backoff = 1000
  const publish = (event: string, payload: unknown) => {
    if (res.destroyed || stop.signal.aborted || !authorized() || res.writableLength > 2 << 20) return cancel()
    res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`)
  }
  async function subscribe() {
    const query = new URLSearchParams({ sync: '1', resume: '1' })
    if (base?.cursor && base.seq <= 0xffffffff) {
      query.set('resume', base.cursor)
      query.set('lastSeq', String(base.seq))
      if (base.prefix) query.set('have', base.prefix)
    } else base = undefined
    const access = manager.ordinary ? connection.record : { ...connection.record, instanceEpoch: scope.instanceEpoch }
    const ws = openStream(access, remotePath(id) + '/stream?' + query)
    let received = Date.now(), first = true
    let timer: NodeJS.Timeout | undefined
    const ping = setInterval(() => {
      if (!authorized()) return cancel()
      if (Date.now() - received > 35000) return ws.terminate()
      if (ws.readyState === WebSocket.OPEN) ws.send('ping')
      res.write(': ping\n\n')
    }, 15000)
    const abort = () => ws.terminate()
    stop.signal.addEventListener('abort', abort)
    await new Promise<void>(resolve => {
      ws.on('message', raw => {
        if (stop.signal.aborted || ws.readyState !== WebSocket.OPEN) return
        try {
          const frame = JSON.parse(raw.toString())
          received = Date.now()
          if (frame.type === 'pong') return
          if (frame.type === 'revoked') return manager.invalidate(connection, 'DEVICE_REVOKED')
          if (frame.type === 'closed' || frame.type === 'error') {
            base = undefined
            return ws.terminate()
          }
          base = mergeFrame(id, base, frame, first)
          first = false
          backoff = 1000
          ws.send(JSON.stringify({ ack: base.seq }))
          // Collapse bursts of upstream deltas to at most 5 renders/sec.
          timer ??= setTimeout(() => {
            timer = undefined
            if (base) publish('view', manager.withSpeedGuard(scope, base.view))
          }, 200)
        } catch {
          base = undefined
          ws.terminate()
        }
      })
      ws.once('error', err => {
        if (err instanceof HubError) manager.invalidate(connection, err.code)
      })
      ws.once('close', resolve)
    })
    clearInterval(ping)
    clearTimeout(timer)
    stop.signal.removeEventListener('abort', abort)
  }

  try {
    while (!stop.signal.aborted) {
      await subscribe()
      if (stop.signal.aborted) break
      publish('retrying', {})
      await delay(backoff * (.5 + Math.random() / 2), null, { signal: stop.signal })
      backoff = Math.min(30000, backoff * 2)
      if (stop.signal.aborted) break
      await manager.connect(scope.hostId)
      manager.current(scope)
    }
  } finally {
    connection.stop.signal.removeEventListener('abort', cancel)
    res.end()
  }
}
