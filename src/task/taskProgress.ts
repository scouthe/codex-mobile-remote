import type { RpcNotification } from '../api/codexRpcClient'

// The protocol uses Unix seconds for turns and milliseconds for item events.
// Older bridges also send ISO strings.
export function taskTimestamp(value: unknown): number | null {
  const ms = typeof value === 'number' ? (value < 1e11 ? value * 1000 : value)
    : typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(ms) && ms > 0 && ms < 8.64e15 ? ms : null
}

export type TaskProgress = {
  turnId: string
  current?: string
  next?: string
  wakeAtMs?: number
  sleepId?: string
}

export function readTaskProgress(value: unknown): TaskProgress | undefined {
  const p = value as Partial<TaskProgress> | null
  if (typeof p?.turnId !== 'string') return
  return {
    turnId: p.turnId,
    current: typeof p.current === 'string' ? p.current : undefined,
    next: typeof p.next === 'string' ? p.next : undefined,
    sleepId: typeof p.sleepId === 'string' ? p.sleepId : undefined,
    wakeAtMs: typeof p.wakeAtMs === 'number' && Number.isSafeInteger(p.wakeAtMs) ? p.wakeAtMs : undefined,
  }
}

// One compact projection per turn, shared by live notifications and reconnects.
export function advanceTaskProgress(
  previous: TaskProgress | undefined,
  event: Pick<RpcNotification, 'method' | 'params' | 'atIso'>,
  activeTurnId: string,
): TaskProgress | undefined {
  const p = event.params as {
    turnId?: string; startedAtMs?: number
    item?: { type?: string; id?: string; durationMs?: number }
    plan?: Array<{ step?: string; status?: string }>
  } | null
  const turnId = p?.turnId || activeTurnId
  if (!turnId || (activeTurnId && turnId !== activeTurnId)) return previous
  const current = previous?.turnId === turnId ? previous : undefined
  if (event.method === 'turn/plan/updated' && Array.isArray(p?.plan)) {
    const steps = p.plan.filter(s => typeof s?.step === 'string' && s.step.trim())
    const index = steps.findIndex(s => s.status === 'inProgress' || s.status === 'in_progress')
    return {
      ...current, turnId,
      current: steps[index]?.step?.trim(),
      next: steps.find((s, i) => i > index && s.status === 'pending')?.step?.trim(),
    }
  }
  if (p?.item?.type === 'sleep') {
    const id = p.item.id
    if (event.method === 'item/started') {
      const start = taskTimestamp(p.startedAtMs) ?? taskTimestamp(event.atIso)
      const duration = p.item.durationMs
      const wakeAtMs = start && typeof duration === 'number' && duration > 0 && Number.isSafeInteger(start + duration)
        ? start + duration : undefined
      return { ...current, turnId, sleepId: id, wakeAtMs }
    }
    if (event.method === 'item/completed' && (!current?.sleepId || current.sleepId === id)) {
      return { ...current, turnId, sleepId: undefined, wakeAtMs: undefined }
    }
  }
  return current
}
