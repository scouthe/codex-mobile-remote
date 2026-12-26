import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { HubError, type Endpoint } from './transport.js'
import type { WindowsSpeed } from '../../shared/windows.js'

export type RecordHost = Endpoint & { hostId: string; deviceId: string; name: string; token: string }
export type Tracked = {
  id: string
  hostId: string
  deviceId: string
  threadId: string
  operation: string
  at: number
  status: 'pending' | 'confirmed' | 'rejected' | 'unknown' | 'checked'
  awaitingReceipt?: boolean
  initialSpeed?: WindowsSpeed | null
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
    const actions = this.actions.filter(a => a.at > Date.now() - 86_400_000 || a.status === 'unknown' || a.status === 'pending'
      || a.awaitingReceipt || a.initialSpeed !== undefined)
    if (actions.some(a => a.hostId === action.hostId && a.deviceId === action.deviceId && a.id === action.id)) {
      throw new HubError('DUPLICATE_ACTION', 409)
    }
    this.save({ records: this.records, actions: [...actions, action] })
  }

  finish(action: Tracked, status: Tracked['status'], createdId?: string) {
    if (this.actions.includes(action)) {
      const result = { ...action, status }
      if (createdId) {
        result.threadId = createdId
        result.awaitingReceipt = true
        result.initialSpeed = null
      }
      this.save({ records: this.records, actions: this.actions.map(a => a === action ? result : a) })
    }
  }

  get outstanding() {
    return this.actions.filter(a => a.status === 'unknown' || a.awaitingReceipt)
  }

  creationFor(hostId: string, threadId: string) {
    return this.actions.find(a => a.hostId === hostId && a.threadId === threadId &&
      a.operation === 'create' && a.initialSpeed !== undefined)
  }

  setInitialSpeed(hostId: string, threadId: string, speed: WindowsSpeed | null | undefined) {
    const action = this.creationFor(hostId, threadId)
    if (!action || action.initialSpeed === speed) return
    this.save({ records: this.records, actions: this.actions.map(a =>
      a === action ? { ...a, initialSpeed: speed } : a) })
  }

  acknowledge(hostId: string, id: string) {
    if (this.actions.some(a => a.hostId === hostId && a.id === id && a.status === 'pending')) {
      throw new HubError('REQUEST_IN_PROGRESS', 409)
    }
    const action = this.outstanding.find(a => a.hostId === hostId && a.id === id)
    if (!action) return
    // Keep the deduplication key even after a manual check.
    this.save({ records: this.records, actions: this.actions.map(a => a !== action ? a :
      { ...a, awaitingReceipt: false, status: a.status === 'unknown' ? 'checked' : a.status }) })
  }
}
