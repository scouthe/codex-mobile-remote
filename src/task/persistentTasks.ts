import type { ThreadGoal } from '../api/appServerDtos'
import type { UiThread } from '../types/codex'
import type { TaskSnapshot, TaskState } from '../types/task'
import { taskTimestamp } from './taskProgress'

const activeStates = new Set<TaskState>(['starting', 'running', 'steering', 'waiting_approval', 'waiting_user_input'])

export function persistentTaskRows(
  threads: UiThread[],
  preferences: Record<string, { effort?: string }>,
  snapshots: Partial<Record<string, TaskSnapshot>>,
  goals: Partial<Record<string, ThreadGoal | null>>,
) {
  return threads.filter(t => (preferences[t.id]?.effort || t.reasoningEffort) === 'persistent').map(thread => {
    const { id } = thread
    const snapshot = snapshots[id]
    const goal = goals[id]
    // A list refresh can tell us why a background task is waiting even though
    // its local lifecycle only knows it is active. Never revive a terminal turn.
    const listWait = thread.taskState === 'waiting_approval' || thread.taskState === 'waiting_user_input'
    const state = snapshot?.state === 'running' && listWait
      ? thread.taskState! : snapshot?.state ?? thread.taskState ?? (thread.inProgress ? 'running' : 'idle')
    const active = state !== 'idle' && activeStates.has(state)
    const progress = active && snapshot?.activeTurnId === snapshot?.progress?.turnId ? snapshot?.progress : undefined
    const activity = snapshot?.currentActivity
    const waiting = state === 'waiting_approval' || state === 'waiting_user_input'
    const resting = active && !waiting && activity?.label === 'Resting'
    const started = taskTimestamp(thread.taskStartedAt) ?? taskTimestamp(snapshot?.startedAt)
    const finished = taskTimestamp(snapshot?.finishedAt)
    return {
      id, title: thread.title, project: thread.projectName, state: state as TaskState | 'idle', active, goal,
      started, finished,
      current: progress?.current || (active && !waiting && !resting ? activity?.label : undefined),
      next: progress?.next,
      resting,
      wakeAt: resting && !waiting ? progress?.wakeAtMs : undefined,
      queue: snapshot?.queueDepth ?? 0,
    }
  }).sort((a, b) => Number(b.active) - Number(a.active))
}

export type PersistentTask = ReturnType<typeof persistentTaskRows>[number]

export function elapsedTime(task: PersistentTask, now: number): number | null {
  const end = task.active ? now : task.finished
  return task.started && end && end >= task.started ? Math.floor((end - task.started) / 1000) : null
}
