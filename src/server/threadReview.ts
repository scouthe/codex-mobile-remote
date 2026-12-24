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

// Called inside the per-thread writer lock. Do not interrupt an ongoing task
// (including a Desktop task waiting on an approval) to start a review.
export async function startIdleReview(server: Rpc, threadId: string, params: unknown) {
  const { thread } = await server.rpc('thread/read', { threadId, includeTurns: false }) as {
    thread?: { status?: { type?: string }; inProgress?: boolean }
  }
  if (!thread || thread.inProgress || !['idle', 'notLoaded'].includes(thread.status?.type ?? '')) {
    throw new Error('Thread is busy or unavailable. Wait for the current task before starting a review.')
  }
  return server.rpc('review/start', params)
}
