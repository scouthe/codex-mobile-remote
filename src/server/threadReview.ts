export class ReviewBusyError extends Error {}

type Rpc = { rpc(method: string, params: unknown): Promise<unknown> }
type ReviewItem = { type?: string; review?: string }
type ReviewTurn = { id: string; status: string; items?: ReviewItem[]; error?: { message?: string } }

// Keep tool outputs, patches, images and unrelated turns off the mobile connection.
// A review may have a child turn as well as a root turn. Never mix two reviews.
export async function readRecentReview(server: Rpc, threadId: string) {
  const page = await server.rpc('thread/turns/list', {
    threadId, limit: 6, sortDirection: 'desc', itemsView: 'full',
  }) as { data: ReviewTurn[] }
  for (const turn of page.data ?? []) {
    const entered = turn.items?.find(item => item.type === 'enteredReviewMode')
    const exited = turn.items?.find(item => item.type === 'exitedReviewMode')
    if (!entered && !exited) continue
    return {
      turnId: turn.id,
      label: entered?.review ?? '',
      status: turn.status,
      text: exited?.review ?? '',
      error: turn.error?.message ?? '',
    }
  }
  return null
}

// A successful start can precede the official active status. Reserve the thread
// until completion. The expiry only removes a stale reservation after a missed
// event; thread/read remains authoritative for long-running reviews.
const starting = new WeakMap<Rpc, Map<string, { id: string; expires: number }>>()

export function resetReviewStarts(server: Rpc) {
  starting.delete(server)
}

export function finishReview(server: Rpc, threadId: string, turnId: string) {
  const entries = starting.get(server)
  const entry = entries?.get(threadId)
  if (entry && turnId && (!entry.id || entry.id === turnId)) entries?.delete(threadId)
}

// Called inside the per-thread writer lock. Do not interrupt an ongoing task
// (including a Desktop task waiting on an approval) to start a review.
export async function startIdleReview(server: Rpc, threadId: string, params: unknown) {
  const { thread } = await server.rpc('thread/read', { threadId, includeTurns: false }) as {
    thread?: { status?: { type?: string }; inProgress?: boolean }
  }
  if (!thread || thread.inProgress || !['idle', 'notLoaded'].includes(thread.status?.type ?? '')) {
    throw new ReviewBusyError('Thread is busy or unavailable. Wait for the current task before starting a review.')
  }
  const entries = starting.get(server) ?? new Map<string, { id: string; expires: number }>()
  starting.set(server, entries)
  const now = Date.now()
  for (const [key, row] of entries) if (row.expires <= now) entries.delete(key)
  const existing = entries.get(threadId)
  if (existing) {
    // A thread created by another client may not yet have a rollout to
    // resume, so the bridge can miss its terminal notification. Only the
    // exact root turn can release a reservation during the idle window.
    const page = await server.rpc('thread/turns/list', {
      threadId, limit: 4, sortDirection: 'desc', itemsView: 'summary',
    }).catch(() => null) as { data?: ReviewTurn[] } | null
    const done = page?.data?.some(turn => turn.id === existing.id
      && ['completed', 'failed', 'interrupted'].includes(turn.status))
    if (!done) throw new ReviewBusyError('Thread is busy starting a review.')
  }
  const entry = { id: '', expires: now + 30_000 }
  entries.set(threadId, entry)
  try {
    const result = await server.rpc('review/start', params) as { turn?: { id?: string } }
    // Completion can arrive before the RPC response. Do not reinsert the entry.
    entry.id = result.turn?.id ?? ''
    return result
  } catch (error) {
    if (entries.get(threadId) === entry) entries.delete(threadId)
    throw error
  }
}
