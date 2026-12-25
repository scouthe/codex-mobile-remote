import { Agent, request } from 'node:https'
import { connect } from 'node:tls'
import { lookup } from 'node:dns'
import { isIPv4 } from 'node:net'
import { WebSocket } from 'ws'
import { z } from 'zod'
import { uuid } from '../../shared/hub.js'

export class HubError extends Error {
  constructor(readonly code: string, readonly status = 400) { super(code) }
}

export type Endpoint = { origin: string; fingerprint: string }
export type Access = Endpoint & { token?: string; instanceEpoch?: string | null }

export function privateAddress(address: string) {
  const [a, b] = address.split('.').map(Number)
  return isIPv4(address) && (a === 10 || (a === 192 && b === 168)
    || (a === 172 && b >= 16 && b <= 31) || (a === 100 && b >= 64 && b <= 127))
}

function parseEndpoint(link: string) {
  const invalid = new HubError('INVALID_PAIR_LINK')
  let url: URL
  try { url = new URL(link) } catch { throw invalid }
  const params = new URLSearchParams(url.hash.slice(1))
  const code = params.get('pair')
  const fingerprint = params.get('fp')?.toLowerCase()
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search
    || !url.port || url.port === '0' || !(privateAddress(url.hostname) || /\.(local|ts\.net)$/.test(url.hostname))
    || ['pair','fp'].some(key => params.getAll(key).length !== 1)
    || params.has('token')
    || !code || !/^[A-HJKMNP-Z2-9]{8}$/.test(code) || !fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint)) throw invalid
  return { origin: url.origin, params, code, fingerprint }
}

export function parsePairLink(link: string) {
  const { params, ...endpoint } = parseEndpoint(link)
  const hostId = params.get('hostId')
  if (params.getAll('hostId').length !== 1 || params.getAll('hub').length !== 1
    || params.get('hub') !== '1' || !hostId || !uuid.safeParse(hostId).success) throw new HubError('INVALID_PAIR_LINK')
  return { ...endpoint, hostId }
}

export function parseOrdinaryLink(link: string) {
  const { params, ...endpoint } = parseEndpoint(link)
  if (params.has('hub') || params.has('hostId')) throw new HubError('INVALID_PAIR_LINK')
  return endpoint
}

export function channel(origin: string): 'lan' | 'tailscale' {
  const { hostname } = new URL(origin)
  const [a, b] = hostname.split('.').map(Number)
  return hostname.endsWith('.ts.net') || (a === 100 && b >= 64 && b <= 127) ? 'tailscale' : 'lan'
}

// Self-signed LAN endpoints: hand the socket to HTTP/ws ONLY after validating
// the exact leaf certificate. Never change Node's global TLS settings.
export function pinnedAgent(endpoint: Endpoint): Agent {
  const { hostname, port } = new URL(endpoint.origin)
  const agent = new Agent({ keepAlive: false, maxCachedSessions: 0 })
  agent.createConnection = (_, done) => {
    if (!done) throw new HubError('UNTRUSTED_ENDPOINT')
    const socket = connect({
      host: hostname, port: Number(port), minVersion: 'TLSv1.2',
      servername: isIPv4(hostname) ? undefined : hostname, rejectUnauthorized: false,
      lookup: (name, opts, finish) => lookup(name, 4, (err, ip) => {
        if (err || !privateAddress(ip)) return finish(new HubError('UNTRUSTED_ENDPOINT'), '', 4)
        if (opts.all) return finish(null, [{ address: ip, family: 4 }])
        finish(null, ip, 4)
      }),
    })
    const failed = (err: Error) => done(err, socket)
    socket.once('error', failed)
    socket.setTimeout(8000, () => socket.destroy(new HubError('OFFLINE', 503)))
    socket.once('secureConnect', () => {
      socket.setTimeout(0)
      const hash = socket.getPeerCertificate().fingerprint256?.replace(/:/g, '').toLowerCase()
      if (!hash || hash !== endpoint.fingerprint) {
        socket.destroy(new HubError('CERTIFICATE_MISMATCH', 403))
        return
      }
      socket.off('error', failed)
      done(null, socket)
    })
    return undefined
  }
  return agent
}

function headers(access: Access) {
  return {
    ...(access.token && { Authorization: 'Bearer ' + access.token }),
    ...(access.instanceEpoch && { 'X-Hub-Instance-Epoch': access.instanceEpoch }),
  }
}

export function openStream(access: Access, path: string) {
  return new WebSocket(access.origin.replace(/^https:/, 'wss:') + path, {
    agent: pinnedAgent(access), headers: headers(access),
    perMessageDeflate: false, followRedirects: false, handshakeTimeout: 12000, maxPayload: 16 << 20,
  })
}

const errorStatus = new Map<string, number>([
  ['DESKTOP_OFFLINE', 503], ['DESKTOP_DISCONNECTED', 409], ['DESKTOP_ONLY_REQUIRED', 403],
  ['PERMISSION_DENIED', 403], ['DEVICE_REVOKED', 401], ['THREAD_BUSY', 409], ['THREAD_NOT_FOUND', 404],
  ['UNSUPPORTED_CAPABILITY', 501], ['PROTOCOL_MISMATCH', 400], ['RESULT_UNKNOWN', 502],
  ['INVALID_REQUEST', 400], ['THREAD_NOT_RUNNING', 409], ['TURN_MISMATCH', 409],
  ['IDEMPOTENCY_CONFLICT', 409], ['REQUEST_IN_PROGRESS', 409],
])
const wireError = z.object({
  code: z.string(), outcome: z.enum(['unknown', 'not_dispatched']), clientRequestId: uuid.nullable(),
})

export async function call(access: Access, path: string, body?: object | null, signal?: AbortSignal): Promise<unknown> {
  // The ordinary interrupt route uses an empty POST, not a JSON payload.
  const write = body !== undefined
  const payload = body && Buffer.from(JSON.stringify(body))
  if (payload && payload.length > 1 << 20) throw new HubError('INVALID_REQUEST', 413)
  const unknown = new HubError(write ? 'RESULT_UNKNOWN' : 'OFFLINE', write ? 502 : 503)
  return new Promise((resolve, reject) => {
    const req = request(access.origin + path, {
      agent: pinnedAgent(access), signal, method: write ? 'POST' : 'GET',
      headers: { ...headers(access), ...(payload && {
        'Content-Type': 'application/json', 'Content-Length': payload.length,
      }) },
    }, res => {
      const chunks: Buffer[] = []
      let bytes = 0
      res.on('data', (buf: Buffer) => {
        if ((bytes += buf.length) > 16 << 20) return res.destroy()
        chunks.push(buf)
      })
      res.on('error', () => reject(unknown))
      res.once('end', () => {
        try {
          const json = JSON.parse(Buffer.concat(chunks).toString())
          const status = res.statusCode || 502
          if (status === 200 && json?.ok === true) return resolve(json.data)
          const code = json?.error?.code ?? json?.code
          if (status === 401) return reject(new HubError('DEVICE_REVOKED', 401))
          if (payload && path.startsWith('/api/hub/v1/')) {
            const error = wireError.safeParse(json?.error)
            if (json?.ok !== false || !error.success || errorStatus.get(code) !== status
              || (error.data.clientRequestId !== null && error.data.clientRequestId !== (body as {clientRequestId: string}).clientRequestId)
              || (error.data.outcome === 'unknown') !== ['RESULT_UNKNOWN','REQUEST_IN_PROGRESS'].includes(code)) {
              return reject(unknown)
            }
          }
          if (typeof code === 'string' && errorStatus.get(code) === status) {
            return reject(new HubError(code, status))
          }
          if (status === 403) return reject(new HubError('PERMISSION_DENIED', 403))
          if (status === 400 && path === '/api/pair') return reject(new HubError('PAIR_REJECTED'))
          if (status === 400 && !write) return reject(new HubError('READ_REJECTED', 400))
          reject(unknown)
        } catch { reject(unknown) }
      })
    })
    const timer = setTimeout(() => req.destroy(unknown), path.startsWith('/api/changes') ? 50000 : 18000)
    req.once('close', () => clearTimeout(timer))
    req.on('error', err => reject(err instanceof HubError ? err : unknown))
    req.end(payload)
  })
}
