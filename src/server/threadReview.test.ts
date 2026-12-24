import { describe, expect, it, vi } from 'vitest'
import { readRecentReview, startIdleReview } from './threadReview'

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

  it('checks the official live thread before starting, including Desktop turns', async () => {
    const rpc = vi.fn().mockResolvedValueOnce({ thread: { status: { type: 'active' } } })
      .mockResolvedValueOnce({ thread: { status: { type: 'idle' } } }).mockResolvedValueOnce('started')
    await expect(startIdleReview({ rpc }, 't', {})).rejects.toThrow('busy')
    expect(rpc).toHaveBeenCalledTimes(1)
    await expect(startIdleReview({ rpc }, 't', { threadId: 't' })).resolves.toBe('started')
    expect(rpc).toHaveBeenLastCalledWith('review/start', { threadId: 't' })
  })
})
