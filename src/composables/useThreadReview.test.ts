import { afterEach, describe, expect, it, vi } from 'vitest'
import { parseReviewText, startThreadReview } from '../api/codexGateway'
import type { UiReviewSnapshot } from '../types/codex'
import { useThreadReview } from './useThreadReview'

const scope = { scope: 'workspace', baseBranch: null, commitSha: null, isGitRepo: true } as UiReviewSnapshot
const review = 'Summary\n\nFull review comments:\n\n- [P1] Wrong id — /tmp/a.ts:5-6\n  Wrong.\n\n- [P2] Invalid — C:\\foo.ts:21\n  Broken.'
const reply = (result: unknown) => Response.json({ result })
const opened = () => reply({ turn: { id: 'r' }, reviewThreadId: 't' })

describe('inline code review', () => {
  afterEach(() => { vi.unstubAllGlobals() })

  it('sends the exact official target and never silently changes the selected scope', async () => {
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => opened())
    vi.stubGlobal('fetch', fetch)
    await startThreadReview('t', scope)
    await startThreadReview('t', { ...scope, scope: 'baseBranch', baseBranch: 'main' })
    await startThreadReview('t', { ...scope, scope: 'commit', commitSha: 'abc' })
    await expect(startThreadReview('t', { ...scope, scope: 'commit' })).rejects.toThrow('Commit')
    await expect(startThreadReview('t', { ...scope, scope: 'baseBranch' })).rejects.toThrow('branch')
    expect(fetch.mock.calls.map(([, init]) => JSON.parse(String(init.body)))).toEqual([
      { type: 'uncommittedChanges' }, { type: 'baseBranch', branch: 'main' }, { type: 'commit', sha: 'abc', title: null },
    ].map(target => ({ method: 'review/start', params: { threadId: 't', delivery: 'inline', target } })))
  })

  it('keeps a plain review visible, and separates individual findings, lines and their bodies', () => {
    expect(parseReviewText('No issues.').summary).toBe('No issues.')
    const { findings, summary } = parseReviewText(review)
    expect(summary).toBe('Summary')
    expect(findings).toMatchObject([
      { title: '[P1] Wrong id', startLine: 5, endLine: 6, body: 'Wrong.' },
      { title: '[P2] Invalid', startLine: 21, endLine: 21, body: 'Broken.' },
    ])
    expect(findings[0].rawText).not.toContain('Invalid')
  })

  it('shows a busy message for concurrent clients and allows a later retry', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(reply(null))
      .mockResolvedValueOnce(Response.json({ error: 'busy' }, { status: 409 })).mockResolvedValueOnce(opened()))
    const vm = useThreadReview()
    vm.open('t')
    await vm.start(scope)
    expect(vm.state.error).toBe('This chat is busy. Try again later.')
    expect(vm.state.starting).toBe(false)
    await vm.start(scope)
    expect(vm.state.running).toBe(true)
    expect(vm.state.error).toBe('')
  })

  it('handles fast events before HTTP, deduplicates starts and ignores other threads and stale reads', async () => {
    let finish!: (value: Response) => void
    const stale = new Promise<Response>(resolve => { finish = resolve })
    const fetch = vi.fn().mockReturnValueOnce(stale).mockResolvedValueOnce(opened())
    vi.stubGlobal('fetch', fetch)
    const vm = useThreadReview()
    vm.open('t')
    const start = vm.start(scope)
    void vm.start(scope)
    const event = (threadId: string, turnId: string, type: string, text: string) => vm.observe({
      method: type === 'enteredReviewMode' ? 'item/started' : 'item/completed', atIso: '',
      params: { threadId, turnId, item: { type, review: text } },
    })
    event('t', 'r', 'enteredReviewMode', 'current changes')
    event('t', 'r', 'exitedReviewMode', review)
    await start
    finish(reply(null))
    event('another', 'r', 'exitedReviewMode', 'wrong')
    event('t', 'old', 'exitedReviewMode', 'stale')
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(vm.state.result?.summary).toBe('Summary')
    expect(vm.state.running).toBe(false)
    vm.open('')
    expect(vm.state.result).toBeNull()
  })
})
