import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { exec } = vi.hoisted(() => ({ exec: vi.fn() }))
vi.mock('node:child_process', async () => {
  const { promisify } = await import('node:util')
  const execFile = vi.fn()
  Object.defineProperty(execFile, promisify.custom, { value: exec })
  return { execFile }
})
import { DshConnection } from './dshConnection.js'

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, {
    status: 303, headers: { 'Set-Cookie': 'dsh-auth-test=private-cookie; Max-Age=3600' },
  })))
})
afterEach(() => { vi.unstubAllGlobals(); vi.resetAllMocks() })

const config = async () => ({ upstreamUrl: 'http://127.0.0.1:3081/', journalUnit: 'psh.service' })
const launch = 'dsh web: http://127.0.0.1:3081/?token=fixture-token\n'

describe('DSH journal authorization after a host restart', () => {
  it('reads the latest launch URL from a user unit, without limiting the journal before filtering', async () => {
    exec.mockImplementation(async (_command, args: string[]) => ({ stdout: args.includes('--user') ? launch : '' }))
    const session = await new DshConnection({ config }).ready()
    expect(session.cookie).toBe('dsh-auth-test=private-cookie')
    expect(exec).toHaveBeenCalledExactlyOnceWith('journalctl', expect.arrayContaining([
      '--user', '--unit=psh.service', '--reverse', '--grep=dsh web:.*[?&]token=', '--lines=1',
    ]), expect.objectContaining({ timeout: 5000, maxBuffer: 32768 }))
    expect(fetch).toHaveBeenCalledWith(expect.objectContaining({ href: 'http://127.0.0.1:3081/?token=fixture-token' }), expect.anything())
  })

  it('retains system-unit support when the user journal has no launch URL', async () => {
    exec.mockImplementation(async (_command, args: string[]) => ({ stdout: args.includes('--user') ? '' : launch }))
    expect((await new DshConnection({ config }).ready()).cookie).toBe('dsh-auth-test=private-cookie')
    expect(exec).toHaveBeenCalledTimes(2)
  })

  it('reports an unavailable launch token without starting DSH or calling the upstream', async () => {
    exec.mockRejectedValue(new Error('journal unavailable'))
    await expect(new DshConnection({ config }).ready()).rejects.toThrow('无法读取 DSH 的启动授权')
    expect(fetch).not.toHaveBeenCalled()
  })
})
