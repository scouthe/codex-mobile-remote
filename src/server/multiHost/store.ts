import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { HubError, type Endpoint } from './transport.js'

export type RecordHost = Endpoint & { hostId: string; deviceId: string; name: string; token: string }
export type Tracked = {
  id: string
  hostId: string
  deviceId: string
  threadId: string
  operation: string
  at: number
  status: 'pending' | 'confirmed' | 'rejected' | 'unknown'
}
type Saved = { records: RecordHost[]; actions: Tracked[] }

// Owner-only, outside both the project tree and the official Codex configuration.
// Keep the encryption key separate so an exported registry is not a bearer token.
export class HubStore {
  private key?: Buffer
  private data: Saved = { records: [], actions: [] }
  private readonly file: string
  constructor(private readonly dir = join(homedir(), '.local', 'share', 'codex-remote', 'hub-v1')) {
    this.file = join(dir, 'registry.bin')
    if (!existsSync(this.file)) return
    const data = readFileSync(this.file)
    this.key = readFileSync(join(dir, 'key'))
    const dec = createDecipheriv('aes-256-gcm', this.key, data.subarray(0, 12))
    dec.setAuthTag(data.subarray(12, 28))
    this.data = JSON.parse(Buffer.concat([dec.update(data.subarray(28)), dec.final()]).toString())
    for (const action of this.data.actions) {
      if (action.status === 'pending') action.status = 'unknown'
    }
  }

  get records() { return this.data.records }
  get actions() { return this.data.actions }

  private save(data: Saved) {
    if (!this.key) {
      mkdirSync(this.dir, { mode: 0o700, recursive: true })
      const path = join(this.dir, 'key')
      if (!existsSync(path)) writeFileSync(path, randomBytes(32), { flag: 'wx', mode: 0o600 })
      this.key = readFileSync(path)
    }
    const iv = randomBytes(12)
    const enc = createCipheriv('aes-256-gcm', this.key, iv)
    const body = Buffer.concat([enc.update(JSON.stringify(data)), enc.final()])
    const temp = this.file + '.' + randomUUID()
    writeFileSync(temp, Buffer.concat([iv, enc.getAuthTag(), body]), { flag: 'wx', mode: 0o600 })
    renameSync(temp, this.file)
    this.data = data
  }

  replace(hostId: string, next?: RecordHost) {
    const records = this.records.filter(h => h.hostId !== hostId)
    if (next) records.push(next)
    const actions = this.actions.filter(a => (a.hostId !== hostId && a.hostId !== 'win-' + hostId) || a.deviceId === next?.deviceId)
    this.save({ records, actions })
  }

  begin(action: Tracked) {
    const actions = this.actions.filter(a => a.at > Date.now() - 86_400_000 || a.status === 'unknown' || a.status === 'pending')
    if (actions.some(a => a.hostId === action.hostId && a.deviceId === action.deviceId && a.id === action.id)) {
      throw new HubError('DUPLICATE_ACTION', 409)
    }
    this.save({ records: this.records, actions: [...actions, action] })
  }

  finish(action: Tracked, status: Tracked['status']) {
    if (this.actions.includes(action)) {
      this.save({ records: this.records, actions: this.actions.map(a => a === action ? { ...a, status } : a) })
    }
  }

  acknowledge(hostId: string, id: string) {
    this.save({ records: this.records, actions: this.actions.filter(a => a.hostId !== hostId || a.id !== id || a.status !== 'unknown') })
  }
}
