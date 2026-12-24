import { describe, expect, it, vi } from 'vitest'
import { finishReview, readRecentReview, resetReviewStarts, startIdleReview } from './threadReview'

describe('review bridge', () => {
  it('projects the most recent review only, without mixing in older findings or large items', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: [
      { id: 'child', status: 'inProgress', items: [{ type: 'commandExecution', output: 'large' }] },
      { id: 'new', status: 'inProgress', items: [{ type: 'enteredReviewMode', review: 'current changes' }] },
      { id: 'old', status: 'completed', items: [{ type: 'exitedReviewMode', review: 'obsolete' }] },
    ] })
    expect(await readRecentReview({ rpc }, 't')).toEqual({
      turnId: 'new', status: 'inProgress', label: 'current changes', text: '', error: '',
    })
    expect(rpc).toHaveBeenCalledWith('thread/turns/list', {
      threadId: 't', limit: 6, sortDirection: 'desc', itemsView: 'full',
    })
  })

  it('blocks a second client in the idle window and releases on completion or restart', async () => {
    const rpc = vi.fn(async (method: string) => method === 'thread/read'
      ? { thread: { status: { type: 'idle' } } } : { turn: { id: 'r' } })
    const server = { rpc }
    const start = () => startIdleReview(server, 't', {})
    await start()
    finishReview(server, 't', 'stale')
    await expect(start()).rejects.toThrow('busy')
    expect(rpc.mock.calls.filter(([method]) => method === 'review/start')).toHaveLength(1)
    finishReview(server, 't', 'r')
    await start()
    resetReviewStarts(server)
    await start()
  })

  it('recovers a missed completion only when the recent root ID matches', async () => {
    let id = 'old'
    const server = { rpc: vi.fn(async (method: string) => {
      if (method === 'thread/read') return { thread: { status: { type: 'idle' } } }
      if (method === 'thread/turns/list') return { data: [{ id, status: 'completed' }] }
      return { turn: { id: 'new' } }
    }) }
    await startIdleReview(server, 't', {})
    await expect(startIdleReview(server, 't', {})).rejects.toThrow('busy')
    id = 'new'
    await startIdleReview(server, 't', {})
  })

  it('checks the official live thread before starting, including Desktop turns', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ thread: { status: { type: 'active' } } })
      .mockResolvedValueOnce({ thread: { status: { type: 'idle' } } }).mockResolvedValueOnce('started')
    await expect(startIdleReview({ rpc }, 't', {})).rejects.toThrow('busy')
    expect(rpc).toHaveBeenCalledTimes(1)
    await expect(startIdleReview({ rpc }, 't', { threadId: 't' })).resolves.toBe('started')
    expect(rpc).toHaveBeenLastCalledWith('review/start', { threadId: 't' })
  })
})
