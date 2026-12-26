// Standalone, HTTPS-only test listener. Do not import the main CLI or start
// the Linux bridge: even a normal startup can bootstrap an app-server.
import { createServer } from 'node:https'
import { X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'
import { createAuthSession } from '../server/authMiddleware.js'
import { resolveWebPassword } from '../server/passwordSetupStore.js'
import { createHubBridge } from '../server/multiHost/routes.js'
import { privateAddress } from '../server/multiHost/transport.js'

const [ip, certFile, keyFile] = process.argv.slice(2)
if (!ip || !privateAddress(ip) || !certFile || !keyFile) {
  throw new Error('Usage: identityServer.js PRIVATE_IPV4 CERT_PEM KEY_PEM')
}
const cert = readFileSync(certFile)
const certificate = new X509Certificate(cert)
if (!certificate.checkIP(ip)) throw new Error('Certificate must include the listener IP')
const dist = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist')
const html = readFileSync(join(dist, 'index.html'), 'utf8')
  .replace('<head>', '<head><meta name="hub-identity-only" content="true">')
const { password } = resolveWebPassword(true, process.env.CODEX_HOME || join(homedir(), '.codex'))
const auth = createAuthSession({ password, isolated: true })
const bridge = createHubBridge(auth, undefined, { ordinaryOnly: true })
const app = express()
app.disable('x-powered-by')
app.use((req, res, next) => {
  res.set({ 'Cache-Control': 'no-store', 'X-Frame-Options': 'DENY', 'Referrer-Policy': 'no-referrer' })
  if (req.headers.host !== ip + ':5901' || (req.method === 'POST' && req.headers.origin !== 'https://' + ip + ':5901')) {
    res.sendStatus(403)
    return
  }
  next()
})
app.use(bridge.middleware)
app.use(auth.middleware)
app.use('/assets', express.static(join(dist, 'assets')))
app.use('/icons', express.static(join(dist, 'icons')))
app.get('/', (_, res) => res.type('html').send(html))
const server = createServer({ key: readFileSync(keyFile), cert, minVersion: 'TLSv1.2' }, app)
server.listen(5901, ip, () => console.log('Identity only:', ip, certificate.fingerprint256))
