import { describe, expect, it } from 'vitest'
import { normalizeThreadSummaryV2 } from '../api/normalizers/v2'
import { elapsedTime, persistentTaskRows } from './persistentTasks'
import { createTaskSnapshot, reduceTaskSnapshot } from './taskStateReducer'
import { taskTimestamp } from './taskProgress'

const at = 1798135800
const atIso = new Date(at * 1000).toISOString()
const event = (method: string, params: unknown) => ({ threadId: 't', notification: { method, params, atIso } })
const thread = normalizeThreadSummaryV2({ thread: {
  id: 't', cwd: '/tmp', name: 'long task', createdAt: at, updatedAt: at,
  reasoningEffort: 'persistent', status: { type: 'active', activeFlags: ['waitingOnUserInput'] },
} } as never)

describe('Persistent task board', () => {
  it('includes only persistent sessions, surfaces background waiting and respects newer terminal state', () => {
    const active = createTaskSnapshot('t', { state: 'running', startedAt: atIso })
    const rows = persistentTaskRows([thread, { ...thread, id: 'normal' }], { normal: { effort: 'high' } }, { t: active }, {})
    expect(rows).toHaveLength(1)
    expect(rows[0].state).toBe('waiting_user_input')
    expect(elapsedTime(rows[0], at * 1000 + 3000)).toBe(3)
    const done = { ...active, state: 'completed' as const, finishedAt: new Date(at * 1000 + 1000).toISOString() }
    const [finished] = persistentTaskRows([thread], {}, { t: done }, {})
    expect(finished.state).toBe('completed')
    expect(elapsedTime(finished, at * 1000 + 3000)).toBe(1)
  })

  it('associates stages and estimated wake time with the active turn only', () => {
    let task = reduceTaskSnapshot(undefined, event('turn/started', { turn: { id: 'a', startedAt: at - 10 } }))
    expect(task.startedAt).toBe(new Date((at - 10) * 1000).toISOString())
    task = reduceTaskSnapshot(task, event('turn/plan/updated', { turnId: 'a', plan: [
      { step: 'first', status: 'completed' }, { step: 'now', status: 'inProgress' }, { step: 'later', status: 'pending' },
    ] }))
    const sleep = { type: 'sleep', id: 's', durationMs: 1000 }
    task = reduceTaskSnapshot(task, event('item/started', { turnId: 'a', item: sleep, startedAtMs: at * 1000 + 150 }))
    expect(task.progress).toMatchObject({ current: 'now', next: 'later', wakeAtMs: at * 1000 + 1150 })
    task = reduceTaskSnapshot(task, event('item/completed', { turnId: 'a', item: sleep }))
    expect(task.progress?.wakeAtMs).toBeUndefined()
    task = reduceTaskSnapshot(task, event('turn/started', { turn: { id: 'b', startedAt: at } }))
    expect(task.progress).toBeUndefined()
    expect(task.startedAt).toBe(atIso)
    expect(taskTimestamp('bad date')).toBeNull()
  })
})
