import { reactive } from 'vue'
import { CodexApiError } from '../api/codexErrors'
import {
  getThreadReviewResult, parseReviewText, startThreadReview,
  type RecentReview, type RpcNotification,
} from '../api/codexGateway'
import type { UiReviewResult, UiReviewSnapshot } from '../types/codex'

export function useThreadReview() {
  const state = reactive({
    running: false, starting: false, label: '', error: '', result: null as UiReviewResult | null,
  })
  let threadId = ''
  let turnId = ''
  let revision = 0
  let generation = 0

  function apply(row: RecentReview) {
    revision++
    turnId = row.turnId
    state.running = row.status === 'inProgress' && !row.text
    state.label = row.label
    state.result = row.text.trim() ? parseReviewText(row.text) : null
    state.error = row.error || (!state.running && !state.result ? 'Review ended without a result' : '')
  }

  async function refresh() {
    if (!threadId || state.starting) return
    const current = ++revision
    try {
      const row = await getThreadReviewResult(threadId)
      if (current !== revision) return
      if (row) apply(row)
      else if (state.running) {
        state.running = false
        state.error = 'Review ended without a result'
      }
    } catch {
      if (current === revision) state.error = 'Failed to load review result'
    }
  }

  function open(id: string) {
    generation++
    revision++
    threadId = id
    turnId = ''
    Object.assign(state, { running: false, starting: false, label: '', error: '', result: null })
    if (id) void refresh()
  }

  async function start(snapshot: UiReviewSnapshot) {
    if (!threadId || state.starting || state.running || !snapshot.isGitRepo) return
    const current = generation
    const before = ++revision
    state.starting = true
    state.error = ''
    try {
      const id = await startThreadReview(threadId, snapshot)
      // A quick model can emit both review events before the HTTP reply arrives.
      if (current === generation && before === revision) {
        apply({ turnId: id, label: '', status: 'inProgress', text: '', error: '' })
      }
    } catch (error) {
      if (current === generation && before === revision) {
        state.error = error instanceof CodexApiError && error.status === 409
          ? 'This chat is busy. Try again later.'
          : error instanceof Error ? error.message : 'Failed to start review'
      }
    } finally {
      if (current === generation) state.starting = false
    }
  }

  function observe(notification: RpcNotification) {
    if (!threadId) return
    const { method } = notification
    const params = notification.params as {
      threadId?: string; turnId?: string
      item?: { type?: string; review?: string }
      turn?: { id?: string; rootTurnId?: string; status?: string; error?: { message?: string } }
    } | null
    if ((params?.threadId ?? notification.threadId) !== threadId) return
    const { item, turn } = params ?? {}
    const id = params?.turnId || turn?.rootTurnId || turn?.id
    if (!id) return
    if (method === 'item/started' && item?.type === 'enteredReviewMode') {
      if (id !== turnId || state.running) {
        apply({ turnId: id, label: item.review ?? '', status: 'inProgress', text: '', error: '' })
      }
    } else if (method === 'item/completed' && item?.type === 'exitedReviewMode') {
      if (turnId && turnId !== id && !state.starting) return
      apply({ turnId: id, label: state.label, status: 'completed', text: item.review ?? '', error: '' })
    } else if (method === 'turn/completed' && id === turnId && state.running) {
      if (turn?.status === 'completed') void refresh()
      else apply({ turnId: id, label: state.label, status: 'failed', text: '', error: turn?.error?.message ?? '' })
    }
  }

  return { state, open, start, refresh, observe }
}
