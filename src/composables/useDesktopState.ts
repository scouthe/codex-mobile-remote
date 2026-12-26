import { computed, ref } from 'vue'
import { useThreadReview } from './useThreadReview'
import {

  archiveThread,
  clearThreadGoal,
  forkThread,
  forkThreadAtTurn,
  getAvailableCollaborationModes,
  getAccountRateLimits,
  renameThread,
  getAvailableModelIds,
  getCurrentModelConfig,
  getPendingServerRequests,
  getSkillsList,
  getThreadDetail,
  getThreadFastDetail,
  getThreadGoal,
  getThreadLiveState,
  getOlderThreadMessages,
  getBackgroundThreadListLimit,
  interruptThreadTurn,
  pickCodexRateLimitSnapshot,
  replyToServerRequest,
  revertThreadFileChanges,
  rollbackThread,
  getThreadGroupsPage,
  getThreadQueueState,
  enqueueThreadMessage,
  removeQueuedThreadMessage,
  reorderQueuedThreadMessage,
  getWorkspaceRootsState,
  getModelCapabilities,
  invalidateModelCatalog,
  updateThreadModelSettings,
  type StoredQueuedMessage,
  setThreadGoal,
  setThreadGoalBudget,
  setWorkspaceRootsState,
  getThreadTitleCache,
  persistThreadTitle,
  generateThreadTitle,
  resumeThread,

  startThread,
  subscribeCodexNotifications,
  startThreadTurn,
  steerThreadTurn,
  type RpcNotification,
  type SkillInfo,
  type ThreadLiveState,
  type WorkspaceRootsState,
} from '../api/codexGateway'
import type { ThreadGoal, ThreadGoalStatus } from '../api/appServerDtos'
import { CodexApiError } from '../api/codexErrors'
import { normalizeFileChangeStatus, toUiFileChanges } from '../api/normalizers/v2'
import type {
  CollaborationModeKind,
  CollaborationModeOption,
  CommandExecutionData,
  UiPendingRequestState,
  ReasoningEffort,
  SpeedMode,
  UiFileChange,
  UiLiveOverlay,
  UiMessage,
  UiPlanData,
  UiPlanStep,
  UiProjectGroup,
  UiRateLimitSnapshot,
  UiServerRequest,
  UiServerRequestReply,
  UiThreadTokenUsage,
  UiTokenUsageBreakdown,
  UiThread,
} from '../types/codex'
import type {
  TaskActiveRequest,
  TaskQueueSummary,
  TaskSnapshot,
  TaskWriterIdentity,
} from '../types/task'
import { taskTimestamp } from '../task/taskProgress'
import { persistentTaskRows } from '../task/persistentTasks'
import { reduceTaskSnapshot } from '../task/taskStateReducer'
import { isBlockingRequest, isServerRequestId, readAsyncQuestions, type ServerRequestId } from '../userQuestions'
import {
  availableEfforts, compatibleEffort, latestModelIds, normalizeReasoningEffort,
  type ModelCapabilities, type ModelSettings,
} from '../modelCapabilities'
import { getPathParent, isProjectlessChatPath, normalizePathForUi, toProjectName } from '../pathUtils.js'
import {
  isAndroidConversationCacheEnabled,
  readAndroidConversationCache,
  writeAndroidConversationCache,
  type AndroidConversationCacheRecord,
} from '../cache/androidConversationCache'

function flattenThreads(groups: UiProjectGroup[]): UiThread[] {
  return groups.flatMap((group) => group.threads)
}

export type ThreadForkStatus = {
  state: 'creating' | 'failed'
  error: string
}

function forkStatusKey(threadId: string, turnId: string): string {
  return `${threadId.trim()}\u0000${turnId.trim()}`
}

function settleTurnMessages(messages: UiMessage[], turnId: string, status: NonNullable<UiMessage['turnStatus']>): UiMessage[] {
  let changed = false
  const next = messages.map((message) => {
    if (message.turnId !== turnId || (message.turnStatus && message.turnStatus !== 'inProgress')) return message
    changed = true
    return { ...message, turnStatus: status }
  })
  return changed ? next : messages
}

export function findAdjacentThreadId(threads: UiThread[], threadId: string): string {
  const targetIndex = threads.findIndex((thread) => thread.id === threadId)
  if (targetIndex < 0) return ''
  return threads[targetIndex + 1]?.id ?? threads[targetIndex - 1]?.id ?? ''
}

const READ_STATE_STORAGE_KEY = 'codex-web-local.thread-read-state.v1'
const UNREAD_CUTOFF_STORAGE_KEY = 'codex-web-local.thread-unread-cutoff.v1'
const THREAD_TOKEN_USAGE_STORAGE_KEY = 'codex-web-local.thread-token-usage.v1'
const THREAD_TERMINAL_OPEN_STORAGE_KEY = 'codex-web-local.thread-terminal-open.v1'
const SELECTED_THREAD_STORAGE_KEY = 'codex-web-local.selected-thread-id.v1'
const SELECTED_MODEL_BY_CONTEXT_STORAGE_KEY = 'codex-web-local.selected-model-by-context.v1'
const LEGACY_SELECTED_MODEL_STORAGE_KEY = 'codex-web-local.selected-model-id.v1'
const PROJECT_ORDER_STORAGE_KEY = 'codex-web-local.project-order.v1'
const PROJECT_DISPLAY_NAME_STORAGE_KEY = 'codex-web-local.project-display-name.v1'
const COLLABORATION_MODE_STORAGE_KEY = 'codex-web-local.collaboration-mode-by-context.v1'
const LEGACY_COLLABORATION_MODE_STORAGE_KEY = 'codex-web-local.collaboration-mode.v1'
const NEW_THREAD_COLLABORATION_MODE_CONTEXT = '__new-thread__'
const NEW_THREAD_PROVIDER_MODEL_CONTEXT_PREFIX = '__new-thread-provider__::'
const EVENT_SYNC_DEBOUNCE_MS = 220
const BACKGROUND_THREAD_PAGINATION_DELAY_MS = 10_000
const RATE_LIMIT_REFRESH_DEBOUNCE_MS = 500
const TURN_START_FOLLOW_UP_SYNC_DELAY_MS = 3000
const RECENT_THREAD_MESSAGE_LOAD_REUSE_MS = 2000
const RECENT_THREAD_LIST_LOAD_REUSE_MS = 2000
const RECENT_THREAD_GOAL_LOAD_REUSE_MS = 2000
const THREAD_STATUS_POLL_INTERVAL_MS = 1500
const FAST_THREAD_BACKGROUND_HYDRATION_DELAY_MS = 300
const RECENT_SKILLS_LOAD_REUSE_MS = 2000
const GLOBAL_SERVER_REQUEST_SCOPE = '__global__'
const AUTO_RETRY_DELAYS_MS = [10_000, 20_000, 40_000]
const CODEX_CLI_MISSING_MESSAGE = 'Codex CLI not found. Install @openai/codex or set CODEXUI_CODEX_COMMAND.'
const ACTIVE_TASK_STATES = new Set<TaskSnapshot['state']>([
  'queued',
  'starting',
  'running',
  'waiting_approval',
  'waiting_user_input',
  'steering',
])
const THREAD_GOAL_STATUSES = new Set<ThreadGoalStatus>([
  'active',
  'paused',
  'blocked',
  'usageLimited',
  'budgetLimited',
  'complete',
])
type SelectThreadResult = 'ok' | 'not-found' | 'error'

function isCodexCliMissingError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '')
  return message.includes('Codex CLI is not available')
}

function isThreadNotFoundError(error: unknown): boolean {
  if (error instanceof CodexApiError && error.status === 404) return true
  const message = error instanceof Error ? error.message : String(error ?? '')
  return /\b404\b|thread.*not found|conversation.*not found|no such thread|no rollout found for thread id/i.test(message)
}

function loadReadStateMap(): Record<string, string> {
  if (typeof window === 'undefined') return {}

  try {
    const raw = window.localStorage.getItem(READ_STATE_STORAGE_KEY)
    if (!raw) return {}

    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
    return parsed as Record<string, string>
  } catch {
    return {}
  }
}

function saveReadStateMap(state: Record<string, string>): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(READ_STATE_STORAGE_KEY, JSON.stringify(state))
}

function loadUnreadCutoffIso(): string {
  if (typeof window === 'undefined') return ''

  const existing = window.localStorage.getItem(UNREAD_CUTOFF_STORAGE_KEY)
  if (existing) return existing

  const initialCutoff = new Date().toISOString()
  window.localStorage.setItem(UNREAD_CUTOFF_STORAGE_KEY, initialCutoff)
  return initialCutoff
}

function saveUnreadCutoffIso(cutoffIso: string): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(UNREAD_CUTOFF_STORAGE_KEY, cutoffIso)
}

function isThreadUpdatedAfterCutoff(updatedAtIso: string, cutoffIso: string): boolean {
  if (!updatedAtIso || !cutoffIso) return false
  const updatedAtMs = new Date(updatedAtIso).getTime()
  const cutoffMs = new Date(cutoffIso).getTime()
  if (!Number.isFinite(updatedAtMs) || !Number.isFinite(cutoffMs)) return false
  return updatedAtMs > cutoffMs
}

export function isThreadUnreadByLastRead(
  updatedAtIso: string,
  threadReadStateIso: string | undefined,
  unreadCutoffIso: string,
): boolean {
  const effectiveLastReadIso = threadReadStateIso ?? unreadCutoffIso
  return isThreadUpdatedAfterCutoff(updatedAtIso, effectiveLastReadIso)
}

function normalizeCollaborationMode(value: unknown): CollaborationModeKind {
  return value === 'plan' ? 'plan' : 'default'
}

function normalizeStoredModelId(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function createStringKeyedRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>
}

function cloneStringKeyedRecord<T>(record: Record<string, T>): Record<string, T> {
  const next = createStringKeyedRecord<T>()
  for (const [key, value] of Object.entries(record)) {
    next[key] = value
  }
  return next
}

function omitStringKeyedRecordKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record
  const next = createStringKeyedRecord<T>()
  for (const [entryKey, value] of Object.entries(record)) {
    if (entryKey !== key) {
      next[entryKey] = value
    }
  }
  return next
}

function pruneThreadContextStateMap<T>(
  stateMap: Record<string, T>,
  threadIds: Set<string>,
): Record<string, T> {
  let changed = false
  const next = createStringKeyedRecord<T>()
  for (const [contextId, value] of Object.entries(stateMap)) {
    if (
      contextId === NEW_THREAD_COLLABORATION_MODE_CONTEXT
      || contextId.startsWith(NEW_THREAD_PROVIDER_MODEL_CONTEXT_PREFIX)
      || threadIds.has(contextId)
    ) {
      next[contextId] = value
      continue
    }
    changed = true
  }
  return changed ? next : stateMap
}

function normalizeProviderContextId(providerId: string): string {
  const normalized = providerId.trim().toLowerCase().replace(/_/g, '-')
  if (!normalized || normalized === 'openai') return 'codex'
  return normalized
}

function isNewThreadContextId(contextId: string): boolean {
  return contextId === NEW_THREAD_COLLABORATION_MODE_CONTEXT
}

function toProviderModelContextId(providerId: string): string {
  const normalizedProviderId = normalizeProviderContextId(providerId)
  if (!normalizedProviderId) return ''
  return `${NEW_THREAD_PROVIDER_MODEL_CONTEXT_PREFIX}${normalizedProviderId}`
}

function toThreadContextId(threadId: string): string {
  const normalizedThreadId = threadId.trim()
  return normalizedThreadId || NEW_THREAD_COLLABORATION_MODE_CONTEXT
}

function loadSelectedModelMap(): Record<string, string> {
  if (typeof window === 'undefined') return createStringKeyedRecord<string>()

  try {
    const raw = window.localStorage.getItem(SELECTED_MODEL_BY_CONTEXT_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return createStringKeyedRecord<string>()

      const next = createStringKeyedRecord<string>()
      for (const [contextId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof contextId !== 'string' || contextId.length === 0) continue
        const normalizedModelId = normalizeStoredModelId(value)
        if (normalizedModelId) {
          next[contextId] = normalizedModelId
        }
      }
      return next
    }
  } catch {
    // Fall back to the legacy global preference below.
  }

  const legacyModelId = normalizeStoredModelId(window.localStorage.getItem(LEGACY_SELECTED_MODEL_STORAGE_KEY))
  const next = createStringKeyedRecord<string>()
  if (legacyModelId) {
    next[NEW_THREAD_COLLABORATION_MODE_CONTEXT] = legacyModelId
  }
  return next
}

function saveSelectedModelMap(state: Record<string, string>): void {
  if (typeof window === 'undefined') return
  try {
    if (Object.keys(state).length === 0) {
      window.localStorage.removeItem(SELECTED_MODEL_BY_CONTEXT_STORAGE_KEY)
    } else {
      window.localStorage.setItem(SELECTED_MODEL_BY_CONTEXT_STORAGE_KEY, JSON.stringify(state))
    }
    window.localStorage.removeItem(LEGACY_SELECTED_MODEL_STORAGE_KEY)
  } catch {
    // Keep in-memory selection working even if localStorage writes fail.
  }
}

function loadSelectedCollaborationModeMap(): Record<string, CollaborationModeKind> {
  if (typeof window === 'undefined') return createStringKeyedRecord<CollaborationModeKind>()

  try {
    const raw = window.localStorage.getItem(COLLABORATION_MODE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return createStringKeyedRecord<CollaborationModeKind>()
      }

      const next = createStringKeyedRecord<CollaborationModeKind>()
      for (const [contextId, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof contextId !== 'string' || contextId.length === 0) continue
        const normalizedMode = normalizeCollaborationMode(value)
        if (normalizedMode === 'plan') {
          next[contextId] = normalizedMode
        }
      }
      return next
    }
  } catch {
    // Fall back to the legacy global preference below.
  }

  return createStringKeyedRecord<CollaborationModeKind>()
}

function readSelectedCollaborationMode(
  state: Record<string, CollaborationModeKind>,
  threadId: string,
): CollaborationModeKind {
  const contextId = toThreadContextId(threadId)
  return normalizeCollaborationMode(state[contextId])
}

function writeSelectedCollaborationModeForContext(
  state: Record<string, CollaborationModeKind>,
  threadId: string,
  mode: CollaborationModeKind,
): Record<string, CollaborationModeKind> {
  const contextId = toThreadContextId(threadId)
  if (isNewThreadContextId(contextId)) {
    return omitStringKeyedRecordKey(state, contextId)
  }
  if (mode === 'plan') {
    const next = cloneStringKeyedRecord(state)
    next[contextId] = 'plan'
    return next
  }
  return omitStringKeyedRecordKey(state, contextId)
}

function saveSelectedCollaborationModeMap(state: Record<string, CollaborationModeKind>): void {
  if (typeof window === 'undefined') return
  try {
    if (Object.keys(state).length === 0) {
      window.localStorage.removeItem(COLLABORATION_MODE_STORAGE_KEY)
    } else {
      window.localStorage.setItem(COLLABORATION_MODE_STORAGE_KEY, JSON.stringify(state))
    }
    window.localStorage.removeItem(LEGACY_COLLABORATION_MODE_STORAGE_KEY)
  } catch {
    // Keep in-memory mode selection working even if localStorage writes fail.
  }
}

function clamp(value: number, minValue: number, maxValue: number): number {
  return Math.min(Math.max(value, minValue), maxValue)
}

function normalizeStoredTokenCount(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.trunc(value))
  }

  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) {
      return Math.max(0, Math.trunc(parsed))
    }
  }

  return null
}

function normalizeTokenUsageBreakdown(value: unknown): UiThreadTokenUsage['last'] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const record = value as Record<string, unknown>
  return {
    totalTokens: normalizeStoredTokenCount(record.totalTokens) ?? 0,
    inputTokens: normalizeStoredTokenCount(record.inputTokens) ?? 0,
    cachedInputTokens: normalizeStoredTokenCount(record.cachedInputTokens) ?? 0,
    outputTokens: normalizeStoredTokenCount(record.outputTokens) ?? 0,
    reasoningOutputTokens: normalizeStoredTokenCount(record.reasoningOutputTokens) ?? 0,
  }
}

function normalizeThreadTokenUsage(value: unknown): UiThreadTokenUsage | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null

  const record = value as Record<string, unknown>
  const total = normalizeTokenUsageBreakdown(record.total)
  const last = normalizeTokenUsageBreakdown(record.last)
  if (!total || !last) return null

  const modelContextWindow = normalizeStoredTokenCount(record.modelContextWindow)
  const currentContextTokens = last.totalTokens
  const remainingContextTokens = typeof modelContextWindow === 'number'
    ? Math.max(modelContextWindow - currentContextTokens, 0)
    : null
  const remainingContextPercent = typeof modelContextWindow === 'number' && modelContextWindow > 0
    ? clamp(Math.round((remainingContextTokens ?? 0) / modelContextWindow * 100), 0, 100)
    : null

  return {
    total,
    last,
    modelContextWindow,
    currentContextTokens,
    remainingContextTokens,
    remainingContextPercent,
  }
}

function loadThreadTokenUsageMap(): Record<string, UiThreadTokenUsage> {
  if (typeof window === 'undefined') return {}

  try {
    const raw = window.localStorage.getItem(THREAD_TOKEN_USAGE_STORAGE_KEY)
    if (!raw) return {}

    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    const normalizedMap: Record<string, UiThreadTokenUsage> = {}
    for (const [threadId, usage] of Object.entries(parsed as Record<string, unknown>)) {
      if (!threadId) continue
      const normalizedUsage = normalizeThreadTokenUsage(usage)
      if (normalizedUsage) {
        normalizedMap[threadId] = normalizedUsage
      }
    }
    return normalizedMap
  } catch {
    return {}
  }
}

function saveThreadTokenUsageMap(state: Record<string, UiThreadTokenUsage>): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(THREAD_TOKEN_USAGE_STORAGE_KEY, JSON.stringify(state))
}

function loadThreadTerminalOpenMap(): Record<string, boolean> {
  if (typeof window === 'undefined') return {}

  try {
    const raw = window.localStorage.getItem(THREAD_TERMINAL_OPEN_STORAGE_KEY)
    if (!raw) return {}

    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    const normalizedMap: Record<string, boolean> = {}
    for (const [threadId, isOpen] of Object.entries(parsed as Record<string, unknown>)) {
      if (threadId && typeof isOpen === 'boolean') {
        normalizedMap[threadId] = isOpen
      }
    }
    return normalizedMap
  } catch {
    return {}
  }
}

function saveThreadTerminalOpenMap(state: Record<string, boolean>): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(THREAD_TERMINAL_OPEN_STORAGE_KEY, JSON.stringify(state))
}

function loadSelectedThreadId(): string {
  if (typeof window === 'undefined') return ''
  const raw = window.localStorage.getItem(SELECTED_THREAD_STORAGE_KEY)
  return raw ?? ''
}

function saveSelectedThreadId(threadId: string): void {
  if (typeof window === 'undefined') return
  if (!threadId) {
    window.localStorage.removeItem(SELECTED_THREAD_STORAGE_KEY)
    return
  }
  window.localStorage.setItem(SELECTED_THREAD_STORAGE_KEY, threadId)
}

function loadProjectOrder(): string[] {
  if (typeof window === 'undefined') return []

  try {
    const raw = window.localStorage.getItem(PROJECT_ORDER_STORAGE_KEY)
    if (!raw) return []

    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return []
    const order: string[] = []
    for (const item of parsed) {
      if (typeof item !== 'string' || item.length === 0) continue
      const normalizedItem = toProjectName(item)
      if (normalizedItem.length > 0 && !order.includes(normalizedItem)) {
        order.push(normalizedItem)
      }
    }
    return order
  } catch {
    return []
  }
}

function saveProjectOrder(order: string[]): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(PROJECT_ORDER_STORAGE_KEY, JSON.stringify(order))
}

function loadProjectDisplayNames(): Record<string, string> {
  if (typeof window === 'undefined') return {}

  try {
    const raw = window.localStorage.getItem(PROJECT_DISPLAY_NAME_STORAGE_KEY)
    if (!raw) return {}

    const parsed = JSON.parse(raw) as unknown
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}

    const displayNames: Record<string, string> = {}
    for (const [projectName, displayName] of Object.entries(parsed as Record<string, unknown>)) {
      const normalizedProjectName = typeof projectName === 'string' ? toProjectName(projectName) : ''
      if (normalizedProjectName.length > 0 && typeof displayName === 'string') {
        displayNames[normalizedProjectName] = displayName
      }
    }
    return displayNames
  } catch {
    return {}
  }
}

function saveProjectDisplayNames(displayNames: Record<string, string>): void {
  if (typeof window === 'undefined') return
  window.localStorage.setItem(PROJECT_DISPLAY_NAME_STORAGE_KEY, JSON.stringify(displayNames))
}

function mergeProjectOrder(previousOrder: string[], incomingGroups: UiProjectGroup[]): string[] {
  const nextOrder: string[] = []

  for (const projectName of previousOrder) {
    if (!nextOrder.includes(projectName)) {
      nextOrder.push(projectName)
    }
  }

  for (const group of incomingGroups) {
    if (!nextOrder.includes(group.projectName)) {
      nextOrder.push(group.projectName)
    }
  }

  return areStringArraysEqual(previousOrder, nextOrder) ? previousOrder : nextOrder
}

function orderGroupsByProjectOrder(incoming: UiProjectGroup[], projectOrder: string[]): UiProjectGroup[] {
  const incomingByName = new Map(incoming.map((group) => [group.projectName, group]))
  const ordered: UiProjectGroup[] = projectOrder
    .map((projectName) => incomingByName.get(projectName) ?? null)
    .filter((group): group is UiProjectGroup => group !== null)

  for (const group of incoming) {
    if (!projectOrder.includes(group.projectName)) {
      ordered.push(group)
    }
  }

  return ordered
}

function areStringArraysEqual(first?: string[], second?: string[]): boolean {
  const left = Array.isArray(first) ? first : []
  const right = Array.isArray(second) ? second : []
  if (left.length !== right.length) return false
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false
  }
  return true
}

function reorderStringArray(items: string[], fromIndex: number, toIndex: number): string[] {
  if (fromIndex < 0 || fromIndex >= items.length || toIndex < 0 || toIndex >= items.length) {
    return items
  }

  if (fromIndex === toIndex) {
    return items
  }

  const next = [...items]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next
}

function areCommandExecutionsEqual(first?: CommandExecutionData, second?: CommandExecutionData): boolean {
  if (!first && !second) return true
  if (!first || !second) return false
  return first.status === second.status && first.aggregatedOutput === second.aggregatedOutput && first.exitCode === second.exitCode
}

function arePlanStepsEqual(first: UiPlanStep[] = [], second: UiPlanStep[] = []): boolean {
  if (first.length !== second.length) return false
  for (let index = 0; index < first.length; index += 1) {
    if (first[index]?.step !== second[index]?.step || first[index]?.status !== second[index]?.status) {
      return false
    }
  }
  return true
}

function arePlanDataEqual(first?: UiPlanData, second?: UiPlanData): boolean {
  if (!first && !second) return true
  if (!first || !second) return false
  return (
    first.explanation === second.explanation &&
    first.isStreaming === second.isStreaming &&
    arePlanStepsEqual(first.steps, second.steps)
  )
}

function isUnsupportedChatGptModelError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  return (
    message.includes('not supported when using codex with a chatgpt account') ||
    message.includes('model is not supported') ||
    message.includes('requires a newer version of codex')
  )
}

/** Errors that are safe to replay because the upstream service may recover. */
export function isRetryableTurnErrorMessage(message: string): boolean {
  const normalized = message.toLowerCase()
  if (!normalized || isUnsupportedChatGptModelError(new Error(message))) return false
  if (/already has an active writer|already has a live local writer|failed to acquire thread writer/.test(normalized)) return false
  if (/cancel(?:led|ed)|interrupt|permission|unauthori[sz]ed|forbidden|invalid (?:request|argument|parameter)|authentication|api key|no rollout found|not found/.test(normalized)) return false
  return /capacity|at capacity|overloaded|rate.?limit|too many requests|http\s*(?:429|500|502|503|504)|(?:^|\s)(?:429|500|502|503|504)(?:\s|$)|temporar(?:y|ily) unavailable|gateway|timeout|timed out|network|connection reset|connection refused|service unavailable|provider unavailable|upstream unavailable|try again/.test(normalized)
}

function areMessageFieldsEqual(first: UiMessage, second: UiMessage): boolean {
  return (
    first.id === second.id &&
    first.role === second.role &&
    first.text === second.text &&
    areStringArraysEqual(first.images, second.images) &&
    areUiFileChangesEqual(first.fileChanges, second.fileChanges) &&
    first.fileChangeStatus === second.fileChangeStatus &&
    first.messageType === second.messageType &&
    first.messagePhase === second.messagePhase &&
    (first.questions === second.questions || JSON.stringify(first.questions) === JSON.stringify(second.questions)) &&
    first.turnDurationMs === second.turnDurationMs &&
    first.turnStatus === second.turnStatus &&
    first.rawPayload === second.rawPayload &&
    first.isUnhandled === second.isUnhandled &&
    areCommandExecutionsEqual(first.commandExecution, second.commandExecution) &&
    arePlanDataEqual(first.plan, second.plan) &&
    first.turnId === second.turnId &&
    first.turnIndex === second.turnIndex &&
    first.isAutomationRun === second.isAutomationRun &&
    first.automationDisplayName === second.automationDisplayName
  )
}

function areMessageArraysEqual(first: UiMessage[], second: UiMessage[]): boolean {
  if (first.length !== second.length) return false
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return false
  }
  return true
}

function mergeMessages(
  previous: UiMessage[],
  incoming: UiMessage[],
  options: { preserveMissing?: boolean; preserveOnlyOlder?: boolean } = {},
): UiMessage[] {
  const previousById = new Map(previous.map((message) => [message.id, message]))

  const mergedIncoming = incoming.map((incomingMessage) => {
    const previousMessage = previousById.get(incomingMessage.id)
    if (previousMessage && areMessageFieldsEqual(previousMessage, incomingMessage)) {
      return previousMessage
    }
    return incomingMessage
  })

  if (options.preserveMissing !== true) {
    return areMessageArraysEqual(previous, mergedIncoming) ? previous : mergedIncoming
  }

  const incomingTurnIndexes = incoming
    .map((message) => message.turnIndex)
    .filter((turnIndex): turnIndex is number => typeof turnIndex === 'number' && Number.isFinite(turnIndex))
  const earliestIncomingTurnIndex = incomingTurnIndexes.length > 0 ? Math.min(...incomingTurnIndexes) : null
  const incomingTurnIds = new Set(incoming.map((message) => message.turnId).filter(Boolean))
  const firstCoveredPreviousIndex = previous.findIndex((message) => incomingTurnIds.has(message.turnId))
  const shouldPreserveMissingMessage = (message: UiMessage, previousIndex: number): boolean => {
    if (options.preserveOnlyOlder !== true || isOptimisticUserMessage(message)) return true
    if (earliestIncomingTurnIndex === null && incomingTurnIds.size > 0) {
      // An official cursor page has stable IDs, not absolute indexes. Keep
      // only the prefix before the first covered turn; missing rows after
      // that boundary may have been removed by a Desktop rollback.
      return firstCoveredPreviousIndex >= 0 && previousIndex < firstCoveredPreviousIndex
    }
    if (earliestIncomingTurnIndex === null) return true
    const turnIndex = message.turnIndex
    // Messages without a turn index (optimistic/live rows from older bridge
    // versions) are retained conservatively; indexed rows in the projected
    // window are authoritative and may have been removed by rollback.
    return typeof turnIndex !== 'number' || !Number.isFinite(turnIndex) || turnIndex < earliestIncomingTurnIndex
  }

  const incomingIndexById = new Map(mergedIncoming.map((message, index) => [message.id, index]))
  const nextIncomingAnchorByPreviousIndex: Array<number | null> = new Array(previous.length).fill(null)
  let nextIncomingAnchor: number | null = null
  for (let index = previous.length - 1; index >= 0; index -= 1) {
    nextIncomingAnchorByPreviousIndex[index] = nextIncomingAnchor
    const incomingIndex = incomingIndexById.get(previous[index].id)
    if (incomingIndex !== undefined) nextIncomingAnchor = incomingIndex
  }

  const preservedByIncomingBoundary = Array.from(
    { length: mergedIncoming.length + 1 },
    () => [] as UiMessage[],
  )
  let previousIncomingAnchor: number | null = null
  for (let previousIndex = 0; previousIndex < previous.length; previousIndex += 1) {
    const previousMessage = previous[previousIndex]
    const matchingIncomingIndex = incomingIndexById.get(previousMessage.id)
    if (matchingIncomingIndex !== undefined) {
      previousIncomingAnchor = matchingIncomingIndex
      continue
    }
    if (!shouldPreserveMissingMessage(previousMessage, previousIndex)) continue
    if (isOptimisticUserMessage(previousMessage) && hasEquivalentUserMessage(previousMessage, incoming)) continue

    const turnIndex = previousMessage.turnIndex
    let boundary: number
    if (
      earliestIncomingTurnIndex !== null
      && typeof turnIndex === 'number'
      && Number.isFinite(turnIndex)
      && turnIndex < earliestIncomingTurnIndex
    ) {
      boundary = 0
    } else if (nextIncomingAnchorByPreviousIndex[previousIndex] !== null) {
      boundary = nextIncomingAnchorByPreviousIndex[previousIndex] as number
    } else if (previousIncomingAnchor !== null) {
      boundary = previousIncomingAnchor + 1
    } else {
      // With no shared anchor, retain the previous snapshot before the new
      // projection. This keeps an optimistic prompt ahead of an assistant
      // response while the persisted user row is still catching up.
      boundary = 0
    }
    preservedByIncomingBoundary[Math.min(boundary, mergedIncoming.length)].push(previousMessage)
  }

  // The incoming projection is authoritative for the order of the turns it
  // contains. Keeping the previous snapshot as the base and appending newly
  // hydrated commands would move those commands after the final response.
  const merged: UiMessage[] = []
  for (let boundary = 0; boundary <= mergedIncoming.length; boundary += 1) {
    merged.push(...preservedByIncomingBoundary[boundary])
    if (boundary < mergedIncoming.length) merged.push(mergedIncoming[boundary])
  }

  return areMessageArraysEqual(previous, merged) ? previous : merged
}

function areUiFileChangesEqual(first?: UiFileChange[], second?: UiFileChange[]): boolean {
  if (!first && !second) return true
  if (!first || !second) return false
  if (first.length !== second.length) return false
  for (let index = 0; index < first.length; index += 1) {
    const firstChange = first[index]
    const secondChange = second[index]
    if (
      firstChange.path !== secondChange.path ||
      firstChange.operation !== secondChange.operation ||
      firstChange.movedToPath !== secondChange.movedToPath ||
      firstChange.diff !== secondChange.diff ||
      firstChange.addedLineCount !== secondChange.addedLineCount ||
      firstChange.removedLineCount !== secondChange.removedLineCount
    ) {
      return false
    }
  }
  return true
}

function normalizeMessageText(value: string): string {
  return value.replace(/\s+/gu, ' ').trim()
}

function isOptimisticUserMessage(message: UiMessage): boolean {
  return message.messageType === 'userMessage.optimistic'
}

function hasOptimisticUserMessages(messages: UiMessage[]): boolean {
  return messages.some(isOptimisticUserMessage)
}

function hasEquivalentUserMessage(target: UiMessage, messages: UiMessage[]): boolean {
  if (target.role !== 'user') return false
  const targetText = normalizeMessageText(target.text)
  const targetImages = Array.isArray(target.images) ? target.images : []
  const targetFileCount = Array.isArray(target.fileAttachments) ? target.fileAttachments.length : 0
  const targetSkillCount = Array.isArray(target.skills) ? target.skills.length : 0

  return messages.some((message) => {
    if (message === target || message.role !== 'user' || isOptimisticUserMessage(message)) return false
    const messageText = normalizeMessageText(message.text)
    const messageImages = Array.isArray(message.images) ? message.images : []
    const messageFileCount = Array.isArray(message.fileAttachments) ? message.fileAttachments.length : 0
    const messageSkillCount = Array.isArray(message.skills) ? message.skills.length : 0
    return (
      messageText === targetText &&
      areStringArraysEqual(messageImages, targetImages) &&
      messageFileCount === targetFileCount &&
      messageSkillCount === targetSkillCount
    )
  })
}

function removeRedundantLiveAgentMessages(previous: UiMessage[], incoming: UiMessage[]): UiMessage[] {
  const incomingMessageIds = new Set(incoming.map((message) => message.id))
  const incomingAssistantTexts = new Set(
    incoming
      .filter((message) => message.role === 'assistant')
      .map((message) => normalizeMessageText(message.text))
      .filter((text) => text.length > 0),
  )

  if (incomingAssistantTexts.size === 0) {
    return previous
  }

  const next = previous.filter((message) => {
    if (message.messageType !== 'agentMessage.live') return true
    if (incomingMessageIds.has(message.id)) return false
    const normalized = normalizeMessageText(message.text)
    if (normalized.length === 0) return false
    return !incomingAssistantTexts.has(normalized)
  })

  return next.length === previous.length ? previous : next
}

function removePersistedLiveMessages(previous: UiMessage[], incoming: UiMessage[]): UiMessage[] {
  const incomingIds = new Set(incoming.map((message) => message.id))
  const next = previous.filter((message) => !incomingIds.has(message.id))
  return next.length === previous.length ? previous : next
}

function upsertMessage(previous: UiMessage[], nextMessage: UiMessage): UiMessage[] {
  const existingIndex = previous.findIndex((message) => message.id === nextMessage.id)
  if (existingIndex < 0) {
    return [...previous, nextMessage]
  }

  const existing = previous[existingIndex]
  if (areMessageFieldsEqual(existing, nextMessage)) {
    return previous
  }

  const next = [...previous]
  next.splice(existingIndex, 1, nextMessage)
  return next
}

type TurnSummaryState = {
  turnId: string
  durationMs: number
}

type TurnActivityState = {
  label: string
  details: string[]
}

type TurnErrorState = {
  message: string
  transient: boolean
}

export type TurnRetryState = {
  threadId: string
  turnId?: string
  attempt: number
  maxAttempts: number
  retryAtMs: number
  remainingSeconds: number
  error: string
  phase: 'scheduled' | 'retrying'
}

type TurnStartedInfo = {
  threadId: string
  turnId: string
  startedAtMs: number
}

type TurnCompletedInfo = {
  threadId: string
  turnId: string
  completedAtMs: number
  startedAtMs?: number
}

const WORKED_MESSAGE_TYPE = 'worked'

function parseIsoTimestamp(value: string): number | null {
  if (!value) return null
  const ms = new Date(value).getTime()
  return Number.isNaN(ms) ? null : ms
}

function formatTurnDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs <= 0) {
    return '<1s'
  }

  const totalSeconds = Math.max(1, Math.round(durationMs / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const parts: string[] = []

  if (hours > 0) {
    parts.push(`${hours}h`)
  }

  if (minutes > 0 || hours > 0) {
    parts.push(`${minutes}m`)
  }

  const displaySeconds = seconds > 0 || parts.length === 0 ? seconds : 0
  parts.push(`${displaySeconds}s`)
  return parts.join(' ')
}

function areTurnSummariesEqual(first?: TurnSummaryState, second?: TurnSummaryState): boolean {
  if (!first && !second) return true
  if (!first || !second) return false
  return first.turnId === second.turnId && first.durationMs === second.durationMs
}

function areTurnActivitiesEqual(first?: TurnActivityState, second?: TurnActivityState): boolean {
  if (!first && !second) return true
  if (!first || !second) return false
  if (first.label !== second.label) return false
  if (first.details.length !== second.details.length) return false
  for (let index = 0; index < first.details.length; index += 1) {
    if (first.details[index] !== second.details[index]) return false
  }
  return true
}

function buildTurnSummaryMessage(summary: TurnSummaryState): UiMessage {
  return {
    id: `turn-summary:${summary.turnId}`,
    role: 'system',
    text: `Worked for ${formatTurnDuration(summary.durationMs)}`,
    messageType: WORKED_MESSAGE_TYPE,
    turnId: summary.turnId,
  }
}

function findLastAssistantMessageIndex(messages: UiMessage[]): number {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    if (messages[index].role === 'assistant') {
      return index
    }
  }
  return -1
}

function insertTurnSummaryMessage(messages: UiMessage[], summary: TurnSummaryState): UiMessage[] {
  const summaryMessage = buildTurnSummaryMessage(summary)
  const sanitizedMessages = messages.filter((message) => message.messageType !== WORKED_MESSAGE_TYPE)
  const insertIndex = findLastAssistantMessageIndex(sanitizedMessages)
  if (insertIndex < 0) {
    return [...sanitizedMessages, summaryMessage]
  }
  const next = [...sanitizedMessages]
  next.splice(insertIndex, 0, summaryMessage)
  return next
}

function omitKey<TValue>(record: Record<string, TValue>, key: string): Record<string, TValue> {
  if (!(key in record)) return record
  const next = { ...record }
  delete next[key]
  return next
}

function omitKeys<TValue>(record: Record<string, TValue>, keys: Set<string>): Record<string, TValue> {
  if (keys.size === 0) return record
  let changed = false
  const next: Record<string, TValue> = {}
  for (const [key, value] of Object.entries(record)) {
    if (keys.has(key)) {
      changed = true
      continue
    }
    next[key] = value
  }
  return changed ? next : record
}

function areThreadFieldsEqual(first: UiThread, second: UiThread): boolean {
  return (
    first.id === second.id &&
    first.title === second.title &&
    first.projectName === second.projectName &&
    first.cwd === second.cwd &&
    first.createdAtIso === second.createdAtIso &&
    first.updatedAtIso === second.updatedAtIso &&
    first.preview === second.preview &&
    first.unread === second.unread &&
    first.inProgress === second.inProgress &&
    first.reasoningEffort === second.reasoningEffort &&
    first.taskStartedAt === second.taskStartedAt &&
    first.taskState === second.taskState &&
    first.sessionRevision === second.sessionRevision &&
    first.sessionActivityKnown === second.sessionActivityKnown &&
    first.pendingRequestState === second.pendingRequestState
  )
}

function areThreadArraysEqual(first: UiThread[], second: UiThread[]): boolean {
  if (first.length !== second.length) return false
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return false
  }
  return true
}

function areGroupArraysEqual(first: UiProjectGroup[], second: UiProjectGroup[]): boolean {
  if (first.length !== second.length) return false
  for (let index = 0; index < first.length; index += 1) {
    if (first[index] !== second[index]) return false
  }
  return true
}

function pruneThreadStateMap<T>(stateMap: Record<string, T>, threadIds: Set<string>): Record<string, T> {
  const nextEntries = Object.entries(stateMap).filter(([threadId]) => threadIds.has(threadId))
  if (nextEntries.length === Object.keys(stateMap).length) {
    return stateMap
  }
  return Object.fromEntries(nextEntries) as Record<string, T>
}

export function removeThreadFromGroups(groups: UiProjectGroup[], threadId: string): UiProjectGroup[] {
  const normalizedThreadId = threadId.trim()
  if (!normalizedThreadId) return groups

  let changed = false
  const nextGroups: UiProjectGroup[] = []

  for (const group of groups) {
    const nextThreads = group.threads.filter((thread) => thread.id !== normalizedThreadId)
    const removedFromGroup = nextThreads.length !== group.threads.length
    if (removedFromGroup) {
      changed = true
    }
    if (nextThreads.length > 0) {
      nextGroups.push(removedFromGroup ? { ...group, threads: nextThreads } : group)
    } else if (group.threads.length === 0) {
      nextGroups.push(group)
    }
  }

  return changed ? nextGroups : groups
}

function mergeThreadGroups(
  previous: UiProjectGroup[],
  incoming: UiProjectGroup[],
): UiProjectGroup[] {
  const previousGroupsByName = new Map(previous.map((group) => [group.projectName, group]))
  const mergedGroups: UiProjectGroup[] = incoming.map((incomingGroup) => {
    const previousGroup = previousGroupsByName.get(incomingGroup.projectName)
    const previousThreadsById = new Map(previousGroup?.threads.map((thread) => [thread.id, thread]) ?? [])

    const mergedThreads = incomingGroup.threads.map((incomingThread) => {
      const previousThread = previousThreadsById.get(incomingThread.id)
      if (previousThread && areThreadFieldsEqual(previousThread, incomingThread)) {
        return previousThread
      }
      return incomingThread
    })

    if (
      previousGroup &&
      previousGroup.projectName === incomingGroup.projectName &&
      areThreadArraysEqual(previousGroup.threads, mergedThreads)
    ) {
      return previousGroup
    }

    return {
      projectName: incomingGroup.projectName,
      threads: mergedThreads,
    }
  })

  return areGroupArraysEqual(previous, mergedGroups) ? previous : mergedGroups
}

function mergeIncomingWithLocalInProgressThreads(
  previous: UiProjectGroup[],
  incoming: UiProjectGroup[],
  inProgressById: Record<string, boolean>,
): UiProjectGroup[] {
  const incomingThreadIds = new Set(flattenThreads(incoming).map((thread) => thread.id))
  const localInProgressThreads = flattenThreads(previous).filter(
    (thread) => inProgressById[thread.id] === true && !incomingThreadIds.has(thread.id),
  )

  if (localInProgressThreads.length === 0) {
    return incoming
  }

  const incomingByProjectName = new Map(incoming.map((group) => [group.projectName, group]))
  const merged: UiProjectGroup[] = incoming.map((group) => ({
    projectName: group.projectName,
    threads: [...group.threads],
  }))

  for (const thread of localInProgressThreads) {
    const existingGroup = incomingByProjectName.get(thread.projectName)
    if (existingGroup) {
      const mergedGroupIndex = merged.findIndex((group) => group.projectName === thread.projectName)
      if (mergedGroupIndex >= 0) {
        merged[mergedGroupIndex] = {
          projectName: merged[mergedGroupIndex].projectName,
          threads: [thread, ...merged[mergedGroupIndex].threads],
        }
      }
      continue
    }

    merged.push({
      projectName: thread.projectName,
      threads: [thread],
    })
  }

  return merged
}

function toProjectNameFromWorkspaceRoot(value: string): string {
  return toProjectName(value)
}

function getRemoteProjectHostLabel(hostId: string): string {
  const normalized = hostId.trim()
  if (!normalized) return ''
  const separatorIndex = normalized.lastIndexOf(':')
  return separatorIndex >= 0 ? normalized.slice(separatorIndex + 1) : normalized
}

function getRemoteProjectDisplayName(remoteProject: NonNullable<WorkspaceRootsState['remoteProjects']>[number]): string {
  const label = remoteProject.label || toProjectName(remoteProject.remotePath) || remoteProject.id
  const hostLabel = getRemoteProjectHostLabel(remoteProject.hostId)
  return hostLabel ? `${label} ${hostLabel}` : label
}

function getRemoteProjectById(rootsState: WorkspaceRootsState | null): Map<string, NonNullable<WorkspaceRootsState['remoteProjects']>[number]> {
  const remoteProjects = rootsState?.remoteProjects ?? []
  return new Map(remoteProjects.map((project) => [project.id, project]))
}

function getWorkspaceProjectOrderPaths(rootsState: WorkspaceRootsState | null): string[] {
  if (!rootsState) return []
  const savedRoots = new Set(rootsState.order)
  const remoteProjectIds = new Set((rootsState.remoteProjects ?? []).map((project) => project.id))
  const orderedRoots = rootsState.projectOrder.filter((item) => savedRoots.has(item) || remoteProjectIds.has(item))
  for (const rootPath of rootsState.order) {
    if (!orderedRoots.includes(rootPath)) orderedRoots.push(rootPath)
  }
  for (const remoteProjectId of remoteProjectIds) {
    if (!orderedRoots.includes(remoteProjectId)) orderedRoots.push(remoteProjectId)
  }
  return orderedRoots
}

function getWorkspaceProjectOrderNames(
  rootsState: WorkspaceRootsState | null,
  duplicateLeafNames: Set<string>,
): string[] {
  const remoteProjectsById = getRemoteProjectById(rootsState)
  return getWorkspaceProjectOrderPaths(rootsState).map((rootPath) => {
    if (remoteProjectsById.has(rootPath)) return rootPath
    const normalizedRootPath = normalizePathForUi(rootPath).trim()
    const leafName = toProjectNameFromWorkspaceRoot(normalizedRootPath)
    return duplicateLeafNames.has(leafName) ? normalizedRootPath : leafName
  })
}

function matchesWorkspaceRootProject(rootPath: string, projectName: string): boolean {
  const normalizedRootPath = normalizePathForUi(rootPath).trim()
  return normalizedRootPath === projectName || toProjectNameFromWorkspaceRoot(rootPath) === projectName
}

export function collectWorkspaceRootPathsForProjectRemoval(
  rootsState: WorkspaceRootsState,
  projectName: string,
): Set<string> {
  const removedRootPaths = new Set<string>()
  for (const rootPath of rootsState.order) {
    if (matchesWorkspaceRootProject(rootPath, projectName)) {
      removedRootPaths.add(rootPath)
    }
  }
  for (const rootPath of rootsState.active) {
    if (matchesWorkspaceRootProject(rootPath, projectName)) {
      removedRootPaths.add(rootPath)
    }
  }
  for (const rootPath of Object.keys(rootsState.labels)) {
    if (matchesWorkspaceRootProject(rootPath, projectName)) {
      removedRootPaths.add(rootPath)
    }
  }
  return removedRootPaths
}

export function buildWorkspaceRootsProjectOrderState(
  rootsState: WorkspaceRootsState,
  orderedProjectNames: string[],
  groups: UiProjectGroup[],
): Pick<WorkspaceRootsState, 'order' | 'active' | 'projectOrder'> {
  const remoteProjectIds = new Set((rootsState.remoteProjects ?? []).map((project) => project.id))
  const rootByProjectName = new Map<string, string>()
  for (const rootPath of rootsState.order) {
    const projectName = toProjectNameFromWorkspaceRoot(rootPath)
    if (!rootByProjectName.has(projectName)) {
      rootByProjectName.set(projectName, rootPath)
    }
  }
  for (const group of groups) {
    const cwd = group.threads[0]?.cwd?.trim() ?? ''
    if (!cwd) continue
    rootByProjectName.set(group.projectName, cwd)
  }

  const nextProjectOrder: string[] = []
  const pushProjectOrderItem = (item: string): void => {
    if (item && !nextProjectOrder.includes(item)) {
      nextProjectOrder.push(item)
    }
  }

  for (const projectName of orderedProjectNames) {
    if (remoteProjectIds.has(projectName)) {
      pushProjectOrderItem(projectName)
      continue
    }
    const rootPath = rootByProjectName.get(projectName)
    if (rootPath) {
      pushProjectOrderItem(rootPath)
    }
  }
  for (const item of getWorkspaceProjectOrderPaths(rootsState)) {
    pushProjectOrderItem(item)
  }

  const nextOrder = nextProjectOrder.filter((item) => rootsState.order.includes(item))
  for (const rootPath of rootsState.order) {
    if (!nextOrder.includes(rootPath)) {
      nextOrder.push(rootPath)
    }
  }

  const nextActive = rootsState.active.filter((rootPath) => nextOrder.includes(rootPath))
  if (nextActive.length === 0 && nextOrder.length > 0) {
    nextActive.push(nextOrder[0])
  }

  return {
    order: nextOrder,
    active: nextActive,
    projectOrder: nextProjectOrder,
  }
}

function orderGroupsByWorkspaceProjectOrder(
  groups: UiProjectGroup[],
  rootsState: WorkspaceRootsState | null,
  duplicateLeafNames: Set<string>,
): UiProjectGroup[] {
  const order = getWorkspaceProjectOrderNames(rootsState, duplicateLeafNames)
  if (order.length === 0) return groups
  const orderIndexByName = new Map(order.map((name, index) => [name, index]))
  return [...groups].sort((first, second) => {
    if (isProjectlessGroup(first) || isProjectlessGroup(second)) return 0
    const firstIndex = orderIndexByName.get(first.projectName) ?? Number.POSITIVE_INFINITY
    const secondIndex = orderIndexByName.get(second.projectName) ?? Number.POSITIVE_INFINITY
    if (firstIndex === secondIndex) return 0
    return firstIndex - secondIndex
  })
}

function collectDuplicateProjectLeafNames(groups: UiProjectGroup[], rootsState: WorkspaceRootsState | null): Set<string> {
  const rootByLeafName = new Map<string, Set<string>>()
  const canonicalWorkspaceRootCountsByLeafName = new Map<string, number>()
  const addPath = (value: string): void => {
    const normalizedPath = normalizePathForUi(value).trim()
    if (!normalizedPath) return
    const leafName = toProjectName(normalizedPath)
    const existing = rootByLeafName.get(leafName) ?? new Set<string>()
    existing.add(normalizedPath)
    rootByLeafName.set(leafName, existing)
  }

  for (const rootPath of rootsState?.order ?? []) {
    const normalizedRootPath = normalizePathForUi(rootPath).trim()
    if (!normalizedRootPath) continue
    const leafName = toProjectName(normalizedRootPath)
    if (!isManagedCodexWorktreePath(normalizedRootPath)) {
      canonicalWorkspaceRootCountsByLeafName.set(leafName, (canonicalWorkspaceRootCountsByLeafName.get(leafName) ?? 0) + 1)
    }
    addPath(rootPath)
  }
  for (const group of groups) {
    for (const thread of group.threads) {
      const normalizedCwd = normalizePathForUi(thread.cwd).trim()
      const leafName = toProjectName(normalizedCwd)
      const isRegisteredRoot = rootsState?.order.some((rootPath) => normalizePathForUi(rootPath).trim() === normalizedCwd) === true
      if (isManagedCodexWorktreePath(normalizedCwd) && !isRegisteredRoot && canonicalWorkspaceRootCountsByLeafName.get(leafName) === 1) continue
      addPath(thread.cwd)
    }
  }

  const duplicateLeafNames = new Set<string>()
  for (const [leafName, paths] of rootByLeafName.entries()) {
    if (paths.size > 1) duplicateLeafNames.add(leafName)
  }
  return duplicateLeafNames
}

function isManagedCodexWorktreePath(value: string): boolean {
  return value.includes('/.codex/worktrees/')
}

function disambiguateProjectGroupsByCwd(
  groups: UiProjectGroup[],
  rootsState: WorkspaceRootsState | null,
): UiProjectGroup[] {
  const duplicateLeafNames = collectDuplicateProjectLeafNames(groups, rootsState)
  if (duplicateLeafNames.size === 0) return groups

  const uniqueCanonicalWorkspaceRootLeafNames = new Set<string>()
  const duplicateCanonicalWorkspaceRootLeafNames = new Set<string>()
  const canonicalWorkspaceRootByLeafName = new Map<string, string>()
  const registeredWorkspaceRoots = new Set<string>()
  for (const rootPath of rootsState?.order ?? []) {
    const normalizedRootPath = normalizePathForUi(rootPath).trim()
    if (!normalizedRootPath) continue
    registeredWorkspaceRoots.add(normalizedRootPath)
    if (isManagedCodexWorktreePath(normalizedRootPath)) continue
    const leafName = toProjectName(normalizedRootPath)
    if (uniqueCanonicalWorkspaceRootLeafNames.has(leafName)) {
      uniqueCanonicalWorkspaceRootLeafNames.delete(leafName)
      duplicateCanonicalWorkspaceRootLeafNames.add(leafName)
      canonicalWorkspaceRootByLeafName.delete(leafName)
    } else if (!duplicateCanonicalWorkspaceRootLeafNames.has(leafName)) {
      uniqueCanonicalWorkspaceRootLeafNames.add(leafName)
      canonicalWorkspaceRootByLeafName.set(leafName, normalizedRootPath)
    }
  }

  const disambiguatedGroups: UiProjectGroup[] = []
  const groupsByProjectName = new Map<string, UiProjectGroup>()
  for (const group of groups) {
    for (const thread of group.threads) {
      const normalizedCwd = normalizePathForUi(thread.cwd).trim()
      const leafName = toProjectName(normalizedCwd)
      const isRegisteredRoot = registeredWorkspaceRoots.has(normalizedCwd)
      const isCanonicalWorktreeThread = isManagedCodexWorktreePath(normalizedCwd)
        && !isRegisteredRoot
        && uniqueCanonicalWorkspaceRootLeafNames.has(leafName)
      let projectName = group.projectName
      if (isCanonicalWorktreeThread && duplicateLeafNames.has(leafName)) {
        projectName = canonicalWorkspaceRootByLeafName.get(leafName) ?? group.projectName
      } else if (normalizedCwd && duplicateLeafNames.has(leafName)) {
        projectName = normalizedCwd
      }
      const nextThread = thread.projectName === projectName ? thread : { ...thread, projectName }
      const existingGroup = groupsByProjectName.get(projectName)
      if (existingGroup) {
        existingGroup.threads.push(nextThread)
      } else {
        const nextGroup = { projectName, threads: [nextThread] }
        groupsByProjectName.set(projectName, nextGroup)
        disambiguatedGroups.push(nextGroup)
      }
    }
  }

  return disambiguatedGroups
}

function addWorkspaceRootPlaceholderGroups(
  groups: UiProjectGroup[],
  rootsState: WorkspaceRootsState | null,
  duplicateLeafNames: Set<string>,
): UiProjectGroup[] {
  if (!rootsState || (rootsState.order.length === 0 && (rootsState.remoteProjects ?? []).length === 0)) return groups
  const existingProjectNames = new Set(groups.map((group) => group.projectName))
  const nextGroups = [...groups]
  const remoteProjectsById = getRemoteProjectById(rootsState)

  for (const rootPath of getWorkspaceProjectOrderPaths(rootsState)) {
    if (remoteProjectsById.has(rootPath)) {
      if (existingProjectNames.has(rootPath)) continue
      nextGroups.push({ projectName: rootPath, threads: [] })
      existingProjectNames.add(rootPath)
      continue
    }
    const normalizedRootPath = normalizePathForUi(rootPath).trim()
    if (!normalizedRootPath) continue
    const leafName = toProjectNameFromWorkspaceRoot(normalizedRootPath)
    const projectName = duplicateLeafNames.has(leafName) ? normalizedRootPath : leafName
    if (existingProjectNames.has(projectName)) continue
    nextGroups.push({ projectName, threads: [] })
    existingProjectNames.add(projectName)
  }

  return nextGroups
}

function toOptimisticThreadTitle(message: string): string {
  const firstLine = message
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0)

  if (!firstLine) return 'Untitled thread'
  return firstLine.slice(0, 80)
}

function toForkedThreadTitle(title: string): string {
  const normalizedTitle = title.trim() || 'Untitled thread'
  return /^fork:\s+/iu.test(normalizedTitle) ? normalizedTitle : `Fork: ${normalizedTitle}`
}

function isProjectlessGroup(group: UiProjectGroup): boolean {
  return group.threads.some((thread) => thread.cwd.trim().length === 0 || isProjectlessChatPath(thread.cwd))
}

export function filterGroupsByWorkspaceRoots(
  groups: UiProjectGroup[],
  rootsState: WorkspaceRootsState | null,
): UiProjectGroup[] {
  const duplicateLeafNames = collectDuplicateProjectLeafNames(groups, rootsState)
  const disambiguatedGroups = disambiguateProjectGroupsByCwd(groups, rootsState)
  const groupsWithWorkspaceRoots = addWorkspaceRootPlaceholderGroups(disambiguatedGroups, rootsState, duplicateLeafNames)
  if (!rootsState || (rootsState.order.length === 0 && (rootsState.remoteProjects ?? []).length === 0)) return groupsWithWorkspaceRoots
  const allowedProjectNames = new Set<string>()
  for (const projectName of getWorkspaceProjectOrderNames(rootsState, duplicateLeafNames)) {
    allowedProjectNames.add(projectName)
  }
  const filteredGroups = groupsWithWorkspaceRoots.filter((group) => allowedProjectNames.has(group.projectName) || isProjectlessGroup(group))
  return orderGroupsByWorkspaceProjectOrder(filteredGroups, rootsState, duplicateLeafNames)
}

export function useDesktopState() {
  const projectGroups = ref<UiProjectGroup[]>([])
  const sourceGroups = ref<UiProjectGroup[]>([])
  const selectedThreadId = ref(loadSelectedThreadId())
  const threadReview = useThreadReview()
  const persistedMessagesByThreadId = ref<Record<string, UiMessage[]>>({})
  // Android restores a bounded local snapshot for the first paint, then
  // validates it against the server revision before deciding whether a full
  // thread/read is still required. Ordinary browsers never populate this map.
  const androidCacheRestoreAttemptedByThreadId = new Set<string>()
  const androidCacheNeedsHydrationByThreadId = new Set<string>()
  const androidCacheWriteTimerByThreadId = new Map<string, ReturnType<typeof setTimeout>>()
  const livePlanMessagesByThreadId = ref<Record<string, UiMessage[]>>({})
  const liveAgentMessagesByThreadId = ref<Record<string, UiMessage[]>>({})
  const liveReasoningTextByThreadId = ref<Record<string, string>>({})
  const liveCommandsByThreadId = ref<Record<string, UiMessage[]>>({})
  const liveFileChangeMessagesByThreadId = ref<Record<string, UiMessage[]>>({})
  const inProgressById = ref<Record<string, boolean>>({})
  // A single reducer-backed view of task lifecycle.  Legacy maps remain in
  // place for compatibility with existing components while new clients can
  // consume this authoritative snapshot without inferring `inProgress`.
  const taskSnapshotsByThreadId = ref<Record<string, TaskSnapshot>>({})
  type FileAttachment = { label: string; path: string; fsPath: string }
  type QueuedMessage = StoredQueuedMessage
  type PendingTurnRequest = ModelSettings & {
    text: string
    imageUrls: string[]
    skills: Array<{ name: string; path: string }>
    fileAttachments: FileAttachment[]
    collaborationMode: CollaborationModeKind
    retryAttempt?: number
  }
  const queuedMessagesByThreadId = ref<Record<string, QueuedMessage[]>>({})
  const queueProcessingByThreadId = ref<Record<string, boolean>>({})
  // A queue GET can race an enqueue/remove/reorder request.  Track a local
  // mutation generation so a late read cannot overwrite a newer optimistic or
  // server-confirmed queue snapshot.
  const queueMutationVersionByThreadId = new Map<string, number>()
  let hasLoadedPersistedQueueState = false
  let lastQueueStateRefreshAt = 0
  const queueClientId = (() => {
    if (typeof window === 'undefined') return 'server'
    const key = 'codex-web-local.task-client-id.v1'
    const existing = window.localStorage.getItem(key)?.trim()
    if (existing) return existing
    const generated = `web-${Math.random().toString(36).slice(2, 10)}`
    window.localStorage.setItem(key, generated)
    return generated
  })()
  const eventUnreadByThreadId = ref<Record<string, boolean>>({})
  const modelIdsByProvider = ref<Record<string, string[]>>({})
  const modelCapabilities = ref<Record<string, ModelCapabilities>>({})
  const threadPreferences = ref<Record<string, Omit<ModelSettings, 'model'>>>({})
  const defaultEffort = ref<ReasoningEffort | ''>('medium')
  const defaultSpeed = ref<SpeedMode>('standard')
  const previousEffort = new Map<string, ReasoningEffort>()
  const pendingSettings = new Map<string, Promise<void>>()
  const settingsRevision = new Map<string, number>()
  let modelRefresh = 0
  const availableModelIds = computed(() => modelIdsByProvider.value[readProviderIdForThread(selectedThreadId.value)] ?? [])
  const availableCollaborationModes = ref<CollaborationModeOption[]>([
    { value: 'default', label: 'Default' },
    { value: 'plan', label: 'Plan' },
  ])
  const selectedCollaborationModeByContext = ref<Record<string, CollaborationModeKind>>(
    loadSelectedCollaborationModeMap(),
  )
  const selectedModelIdByContext = ref<Record<string, string>>(loadSelectedModelMap())
  const selectedCollaborationMode = ref<CollaborationModeKind>(
    readSelectedCollaborationMode(selectedCollaborationModeByContext.value, selectedThreadId.value),
  )
  const selectedModelId = computed(() => readModelIdForThread(selectedThreadId.value))
  const selectedReasoningEffort = computed(() => readSettings(selectedThreadId.value).effort)
  const selectedSpeedMode = computed<SpeedMode>(() => speedMode(readSettings(selectedThreadId.value)))
  const activeProviderId = ref('')
  const codexCliMissingError = ref('')
  const readStateByThreadId = ref<Record<string, string>>(loadReadStateMap())
  const unreadCutoffIso = ref(loadUnreadCutoffIso())
  const projectOrder = ref<string[]>(loadProjectOrder())
  const projectDisplayNameById = ref<Record<string, string>>(loadProjectDisplayNames())
  const loadedVersionByThreadId = ref<Record<string, string>>({})
  // `updatedAtIso` is not guaranteed to change when a second Codex process
  // appends to a session.  Keep the bridge-provided file revision separately
  // so a poll can invalidate only the affected thread's message cache.
  const loadedSessionRevisionByThreadId = ref<Record<string, string>>({})
  const loadedMessagesByThreadId = ref<Record<string, boolean>>({})
  const hasMoreOlderMessagesByThreadId = ref<Record<string, boolean>>({})
  const loadingOlderMessagesByThreadId = ref<Record<string, boolean>>({})
  const resumedThreadById = ref<Record<string, boolean>>({})
  const turnIndexByTurnIdByThreadId = ref<Record<string, Record<string, number>>>({})
  const turnSummaryByThreadId = ref<Record<string, TurnSummaryState>>({})
  const turnActivityByThreadId = ref<Record<string, TurnActivityState>>({})
  const turnErrorByThreadId = ref<Record<string, TurnErrorState>>({})
  const activeTurnIdByThreadId = ref<Record<string, string>>({})
  const interruptBlockedUntilPersistedByThreadId = ref<Record<string, boolean>>({})
  const threadListedByServerById = ref<Record<string, boolean>>({})
  const persistedUserMessageByThreadId = ref<Record<string, boolean>>({})
  const pendingServerRequestsByThreadId = ref<Record<string, UiServerRequest[]>>({})
  // A reconnect can issue more than one pending-request read while server
  // request/resolved notifications arrive in between.  Keep both a refresh
  // sequence and an event mutation version so an older response cannot
  // resurrect a request that a newer client already answered.
  let pendingServerRequestRefreshSequence = 0
  let pendingServerRequestMutationVersion = 0
  const pendingTurnRequestByThreadId = ref<Record<string, PendingTurnRequest>>({})
  // Fork requests are keyed by the source thread and target turn.  Keeping
  // this separate from the task lifecycle prevents a busy thread from
  // blocking forks of already-completed historical turns and prevents a
  // double click from creating duplicate fork threads.
  const forkStatusByKey = ref<Record<string, ThreadForkStatus>>({})
  const codexRateLimit = ref<UiRateLimitSnapshot | null>(null)
  const threadTokenUsageByThreadId = ref<Record<string, UiThreadTokenUsage>>(loadThreadTokenUsageMap())
  const terminalOpenByThreadId = ref<Record<string, boolean>>(loadThreadTerminalOpenMap())
  const threadModelProviderByThreadId = ref<Record<string, string>>({})
  const threadGoalByThreadId = ref<Record<string, ThreadGoal | null>>({})
  const threadGoalLoadingByThreadId = ref<Record<string, boolean>>({})
  const threadGoalErrorByThreadId = ref<Record<string, string>>({})
  const isThreadGoalSupported = ref(true)

  const threadTitleById = ref<Record<string, string>>({})

  const installedSkills = ref<SkillInfo[]>([])
  const accountRateLimitSnapshots = ref<UiRateLimitSnapshot[]>([])

  const isLoadingThreads = ref(false)
  const isLoadingMessages = ref(false)
  const isThreadListFullyLoaded = ref(false)
  const isSendingMessage = ref(false)
  const isInterruptingTurn = ref(false)
  const speedStatusByContext = ref<Partial<Record<string, 'saving' | 'failed'>>>({})
  const isUpdatingSpeedMode = computed(() => speedStatusForThread(selectedThreadId.value) === 'saving')
  const isRollingBack = ref(false)

  const error = ref('')
  const isPolling = ref(false)
  const hasLoadedThreads = ref(false)

  function extractLocalImagePathFromUrl(value: string): string {
    try {
      const parsed = new URL(value, 'http://localhost')
      if (parsed.pathname !== '/codex-local-image') return ''
      return parsed.searchParams.get('path')?.trim() ?? ''
    } catch {
      return ''
    }
  }

  function shouldReuseAttachedImageFromPrompt(promptText: string): boolean {
    const normalized = promptText.trim().toLowerCase()
    if (!normalized) return false
    return /\b(attached image|attached screenshot|save the attached|copy (the )?screenshot|save screenshot)\b/i.test(normalized)
  }

  function findLatestUserLocalImageUrl(threadId: string): string {
    const persisted = persistedMessagesByThreadId.value[threadId] ?? []
    for (let index = persisted.length - 1; index >= 0; index -= 1) {
      const message = persisted[index]
      if (message.role !== 'user' || !Array.isArray(message.images) || message.images.length === 0) continue
      for (let imageIndex = message.images.length - 1; imageIndex >= 0; imageIndex -= 1) {
        const imageUrl = message.images[imageIndex]?.trim() ?? ''
        if (!imageUrl) continue
        if (extractLocalImagePathFromUrl(imageUrl)) return imageUrl
      }
    }
    return ''
  }
  let stopNotificationStream: (() => void) | null = null
  let threadStatusPollTimer: number | null = null
  type ThreadStatusSnapshot = {
    inProgress: boolean
    revision: string
    terminalTurnId?: string
    terminalState?: 'completed' | 'failed' | 'canceled' | ''
    terminalError?: string
  }
  const lastObservedThreadStatusById = new Map<string, ThreadStatusSnapshot>()
  const sessionActivityByThreadId = new Map<string, ThreadStatusSnapshot>()
  // A live-state response can be a transient diagnostic envelope while the
  // app-server is materializing a turn.  Keep retry intent separate from the
  // observed status so an otherwise successful thread/read fallback does not
  // suppress the next authoritative live read.
  const liveStateRetryByThreadId = new Set<string>()
  let lastStreamEpoch = ''
  let lastStreamSeq = 0
  let eventSyncTimer: number | null = null
  let rateLimitRefreshTimer: number | null = null
  const delayedTurnSyncTimerByThreadId = new Map<string, number>()
  let loadThreadsPromise: Promise<void> | null = null
  const loadMessagePromiseByThreadId = new Map<string, Promise<void>>()
  let refreshSkillsPromise: Promise<void> | null = null
  let lastThreadListLoadAt = 0
  let hasLoadedSkills = false
  let lastSkillsLoadAt = 0
  let lastSkillsLoadKey = ''
  let rateLimitRefreshPromise: Promise<void> | null = null
  let pendingThreadsRefresh = false
  let pendingThreadsRefreshForce = false
  const pendingThreadMessageRefresh = new Set<string>()
  const lastMessageLoadAtByThreadId = new Map<string, number>()
  const lastMessageLoadFailureAtByThreadId = new Map<string, number>()
  let threadListNextCursor: string | null = null
  let threadListBackgroundTimer: number | null = null
  let isLoadingRemainingThreadPages = false
  let hasLoadedAllThreadPages = false
  let loadedThreadListGroups: UiProjectGroup[] = []
  let loadedThreadListRootsState: WorkspaceRootsState | null = null
  let hasHydratedWorkspaceRootsState = false
  let activeReasoningItemId = ''
  const liveAgentMessagePhaseById = new Map<string, UiMessage['messagePhase']>()
  let shouldAutoScrollOnNextAgentEvent = false
  const pendingTurnStartsById = new Map<string, TurnStartedInfo>()
  const retryInFlightThreadIds = new Set<string>()
  const turnRetryByThreadId = ref<Record<string, TurnRetryState>>({})
  const turnRetryTimerByThreadId = new Map<string, ReturnType<typeof setTimeout>>()
  let turnRetryTicker: ReturnType<typeof setInterval> | null = null
  const threadGoalLoadPromiseByThreadId = new Map<string, Promise<void>>()
  const threadGoalMutationVersionByThreadId = new Map<string, number>()
  const lastThreadGoalLoadAtByThreadId = new Map<string, number>()


  const allThreads = computed(() => flattenThreads(projectGroups.value))
  // Accessed only while the board is mounted. No history or per-row goal polling.
  const persistentTasks = computed(() => persistentTaskRows(
    allThreads.value, threadPreferences.value, taskSnapshotsByThreadId.value, threadGoalByThreadId.value,
  ))
  const selectedThread = computed(() =>
    allThreads.value.find((thread) => thread.id === selectedThreadId.value) ?? null,
  )
  const selectedThreadTerminalOpen = computed(() => {
    const threadId = selectedThreadId.value
    return Boolean(threadId && terminalOpenByThreadId.value[threadId] === true)
  })
  const isSelectedThreadInterruptPending = computed(() => {
    const threadId = selectedThreadId.value
    if (!threadId) return false
    return interruptBlockedUntilPersistedByThreadId.value[threadId] === true
  })
  const selectedThreadServerRequests = computed<UiServerRequest[]>(() => {
    const rows: UiServerRequest[] = []
    const selected = selectedThreadId.value
    if (selected && Array.isArray(pendingServerRequestsByThreadId.value[selected])) {
      rows.push(...pendingServerRequestsByThreadId.value[selected])
    }
    if (Array.isArray(pendingServerRequestsByThreadId.value[GLOBAL_SERVER_REQUEST_SCOPE])) {
      rows.push(...pendingServerRequestsByThreadId.value[GLOBAL_SERVER_REQUEST_SCOPE])
    }
    return rows.sort((first, second) => first.receivedAtIso.localeCompare(second.receivedAtIso))
  })
  const selectedTaskSnapshot = computed<TaskSnapshot | null>(() => {
    const threadId = selectedThreadId.value
    return threadId ? taskSnapshotsByThreadId.value[threadId] ?? null : null
  })
  const selectedThreadGoal = computed<ThreadGoal | null>(() => {
    const threadId = selectedThreadId.value
    return threadId ? threadGoalByThreadId.value[threadId] ?? null : null
  })
  const isSelectedThreadGoalLoading = computed(() => {
    const threadId = selectedThreadId.value
    return Boolean(threadId && threadGoalLoadingByThreadId.value[threadId])
  })
  const selectedThreadGoalError = computed(() => {
    const threadId = selectedThreadId.value
    return threadId ? threadGoalErrorByThreadId.value[threadId] ?? '' : ''
  })

  function nextThreadGoalMutationVersion(threadId: string): number {
    const nextVersion = (threadGoalMutationVersionByThreadId.get(threadId) ?? 0) + 1
    threadGoalMutationVersionByThreadId.set(threadId, nextVersion)
    return nextVersion
  }

  function setThreadGoalLoading(threadId: string, loading: boolean): void {
    if (loading) {
      threadGoalLoadingByThreadId.value = {
        ...threadGoalLoadingByThreadId.value,
        [threadId]: true,
      }
      return
    }
    threadGoalLoadingByThreadId.value = omitKey(threadGoalLoadingByThreadId.value, threadId)
  }

  function setThreadGoalError(threadId: string, message: string): void {
    if (message) {
      threadGoalErrorByThreadId.value = {
        ...threadGoalErrorByThreadId.value,
        [threadId]: message,
      }
      return
    }
    threadGoalErrorByThreadId.value = omitKey(threadGoalErrorByThreadId.value, threadId)
  }

  function normalizeThreadGoal(value: unknown): ThreadGoal | null {
    const row = asRecord(value)
    const threadId = readString(row?.threadId).trim()
    const status = readString(row?.status) as ThreadGoalStatus
    if (!row || !threadId || !THREAD_GOAL_STATUSES.has(status)) return null

    return {
      threadId,
      objective: readString(row.objective),
      status,
      tokenBudget: row.tokenBudget === null ? null : readNumber(row.tokenBudget),
      tokensUsed: readNumber(row.tokensUsed) ?? 0,
      timeUsedSeconds: readNumber(row.timeUsedSeconds) ?? 0,
      createdAt: readNumber(row.createdAt) ?? 0,
      updatedAt: readNumber(row.updatedAt) ?? 0,
    }
  }

  function setGoalForThread(threadId: string, goal: ThreadGoal | null): void {
    threadGoalByThreadId.value = {
      ...threadGoalByThreadId.value,
      [threadId]: goal,
    }
    setThreadGoalError(threadId, '')
  }

  function isThreadGoalUnavailableError(unknownError: unknown): boolean {
    const message = unknownError instanceof Error ? unknownError.message : String(unknownError ?? '')
    return /method not found|unknown method|unsupported method|thread\/goal\/(get|set|clear).*not (available|supported)/iu.test(message)
  }

  async function loadThreadGoal(threadId: string, options: { force?: boolean } = {}): Promise<void> {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId || !isThreadGoalSupported.value) return

    const existingLoad = threadGoalLoadPromiseByThreadId.get(normalizedThreadId)
    if (existingLoad) {
      await existingLoad
      return
    }

    const hasCachedGoal = Object.prototype.hasOwnProperty.call(threadGoalByThreadId.value, normalizedThreadId)
    const loadedRecently = Date.now() - (lastThreadGoalLoadAtByThreadId.get(normalizedThreadId) ?? 0) < RECENT_THREAD_GOAL_LOAD_REUSE_MS
    // A reconnect can race the initial refresh (the server emits `ready` as
    // soon as the stream attaches).  Reuse a goal read completed moments ago
    // even for forced recovery; the stream's replay cursor will deliver any
    // missed goal notification without creating a duplicate RPC.
    if (hasCachedGoal && loadedRecently) return

    const mutationVersion = threadGoalMutationVersionByThreadId.get(normalizedThreadId) ?? 0
    setThreadGoalLoading(normalizedThreadId, true)
    setThreadGoalError(normalizedThreadId, '')

    const loadPromise = (async () => {
      try {
        const goal = await getThreadGoal(normalizedThreadId)
        if ((threadGoalMutationVersionByThreadId.get(normalizedThreadId) ?? 0) !== mutationVersion) return
        setGoalForThread(normalizedThreadId, goal)
        lastThreadGoalLoadAtByThreadId.set(normalizedThreadId, Date.now())
      } catch (unknownError) {
        if (isThreadGoalUnavailableError(unknownError)) {
          isThreadGoalSupported.value = false
        }
        setThreadGoalError(
          normalizedThreadId,
          unknownError instanceof Error ? unknownError.message : 'Failed to load thread goal',
        )
      }
    })().finally(() => {
      setThreadGoalLoading(normalizedThreadId, false)
      threadGoalLoadPromiseByThreadId.delete(normalizedThreadId)
    })

    threadGoalLoadPromiseByThreadId.set(normalizedThreadId, loadPromise)
    await loadPromise
  }

  async function updateSelectedGoalBudget(threadId: string, budget: number | null): Promise<boolean> {
    if (!threadId || selectedThreadId.value !== threadId || !selectedThreadGoal.value
      || isSelectedThreadGoalLoading.value || !isThreadGoalSupported.value) return false
    return saveGoalMutation(threadId, () => setThreadGoalBudget(threadId, budget))
  }

  async function updateSelectedThreadGoal(objective: string): Promise<boolean> {
    const threadId = selectedThreadId.value.trim()
    const normalizedObjective = objective.trim()
    if (!threadId || !normalizedObjective || !isThreadGoalSupported.value) return false
    return saveGoalMutation(threadId, () => setThreadGoal(threadId, normalizedObjective))
  }

  async function saveGoalMutation(threadId: string, save: () => Promise<ThreadGoal>): Promise<boolean> {

    const mutationVersion = nextThreadGoalMutationVersion(threadId)
    setThreadGoalLoading(threadId, true)
    setThreadGoalError(threadId, '')
    try {
      const goal = await save()
      if ((threadGoalMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion) {
        setGoalForThread(threadId, goal)
        lastThreadGoalLoadAtByThreadId.set(threadId, Date.now())
      }
      return true
    } catch (unknownError) {
      if (isThreadGoalUnavailableError(unknownError)) {
        isThreadGoalSupported.value = false
      }
      setThreadGoalError(
        threadId,
        unknownError instanceof Error ? unknownError.message : 'Failed to save thread goal',
      )
      return false
    } finally {
      setThreadGoalLoading(threadId, false)
    }
  }

  async function setSelectedThreadGoalStatus(status: ThreadGoalStatus): Promise<boolean> {
    const threadId = selectedThreadId.value.trim()
    const goal = selectedThreadGoal.value
    if (!threadId || !goal || !THREAD_GOAL_STATUSES.has(status) || !isThreadGoalSupported.value) return false

    const mutationVersion = nextThreadGoalMutationVersion(threadId)
    setThreadGoalLoading(threadId, true)
    setThreadGoalError(threadId, '')
    try {
      const updatedGoal = await setThreadGoal(threadId, goal.objective, status)
      if ((threadGoalMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion) {
        setGoalForThread(threadId, updatedGoal)
        lastThreadGoalLoadAtByThreadId.set(threadId, Date.now())
      }
      return true
    } catch (unknownError) {
      if (isThreadGoalUnavailableError(unknownError)) {
        isThreadGoalSupported.value = false
      }
      setThreadGoalError(
        threadId,
        unknownError instanceof Error ? unknownError.message : 'Failed to update thread goal',
      )
      return false
    } finally {
      setThreadGoalLoading(threadId, false)
    }
  }

  async function toggleSelectedThreadGoalStatus(): Promise<boolean> {
    const goal = selectedThreadGoal.value
    if (!goal || (goal.status !== 'active' && goal.status !== 'paused')) return false
    return setSelectedThreadGoalStatus(goal.status === 'active' ? 'paused' : 'active')
  }

  async function clearSelectedThreadGoal(): Promise<boolean> {
    const threadId = selectedThreadId.value.trim()
    if (!threadId || !isThreadGoalSupported.value) return false

    const mutationVersion = nextThreadGoalMutationVersion(threadId)
    setThreadGoalLoading(threadId, true)
    setThreadGoalError(threadId, '')
    try {
      await clearThreadGoal(threadId)
      if ((threadGoalMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion) {
        setGoalForThread(threadId, null)
        lastThreadGoalLoadAtByThreadId.set(threadId, Date.now())
      }
      return true
    } catch (unknownError) {
      if (isThreadGoalUnavailableError(unknownError)) {
        isThreadGoalSupported.value = false
      }
      setThreadGoalError(
        threadId,
        unknownError instanceof Error ? unknownError.message : 'Failed to clear thread goal',
      )
      return false
    } finally {
      setThreadGoalLoading(threadId, false)
    }
  }

  function handleThreadGoalNotification(notification: RpcNotification): boolean {
    if (notification.method === 'thread/goal/updated') {
      const params = asRecord(notification.params)
      const goal = normalizeThreadGoal(params?.goal)
      const threadId = goal?.threadId || readString(params?.threadId).trim()
      if (threadId && goal) {
        nextThreadGoalMutationVersion(threadId)
        setGoalForThread(threadId, goal)
        lastThreadGoalLoadAtByThreadId.set(threadId, Date.now())
        isThreadGoalSupported.value = true
      }
      return true
    }

    if (notification.method === 'thread/goal/cleared') {
      const params = asRecord(notification.params)
      const threadId = readString(params?.threadId).trim()
      if (threadId) {
        nextThreadGoalMutationVersion(threadId)
        setGoalForThread(threadId, null)
        lastThreadGoalLoadAtByThreadId.set(threadId, Date.now())
        isThreadGoalSupported.value = true
      }
      return true
    }

    return false
  }

  /**
   * Read the authoritative task lifecycle for one thread.  The legacy
   * inProgress map is only a compatibility fallback for threads that have
   * not received a reducer snapshot yet; once a snapshot exists, every
   * action and view must use the same state source.
   */
  function isTaskActiveForThread(threadId: string): boolean {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return false
    const snapshot = taskSnapshotsByThreadId.value[normalizedThreadId]
    return snapshot
      ? ACTIVE_TASK_STATES.has(snapshot.state)
      : inProgressById.value[normalizedThreadId] === true
  }

  function updateTaskSnapshot(observation: {
    threadId: string
    atIso?: string
    notification?: RpcNotification
    inProgress?: boolean
    activeTurnId?: string
    terminalTurnId?: string
    queue?: TaskQueueSummary
    activeRequest?: TaskActiveRequest | null
    writerClient?: TaskWriterIdentity | null
    streamCursor?: TaskSnapshot['streamCursor']
    error?: string | null
    terminalState?: 'completed' | 'failed' | 'canceled' | ''
    terminalError?: string
    revision?: string
    fullHydrationDeferred?: boolean
  }): void {
    const threadId = observation.threadId.trim()
    if (!threadId) return
    const previous = taskSnapshotsByThreadId.value[threadId]
    const next = reduceTaskSnapshot(previous, observation)
    if (next === previous) return
    taskSnapshotsByThreadId.value = {
      ...taskSnapshotsByThreadId.value,
      [threadId]: next,
    }
    // The overlay has a separate error map populated by live notifications.
    // Reconcile it too when a shared snapshot recovers missed lifecycle
    // events, or its old error will mask even a healthy/new failed snapshot.
    const hasTerminalOutcome = !observation.notification
      && observation.inProgress === false
      && Boolean(observation.terminalState)
    const hasNewActiveTurn = !observation.notification
      && observation.inProgress === true
      && Boolean(observation.activeTurnId)
      && observation.activeTurnId !== previous?.activeTurnId
      && observation.activeTurnId !== previous?.terminalTurnId
    if (hasTerminalOutcome) {
      if (next.state === 'failed' && next.error) {
        setTurnErrorForThread(threadId, next.error)
      } else if (!next.error && ['completed', 'canceled', 'queued'].includes(next.state)) {
        setTurnErrorForThread(threadId, null)
        clearTurnRetry(threadId)
      }
    } else if (hasNewActiveTurn && !next.error) {
      setTurnErrorForThread(threadId, null)
      clearTurnRetry(threadId)
    }
    // Completion events and shared-session markers are authoritative before
    // message hydration catches up. Settle this turn's cached messages now so
    // the Fork action does not remain blocked by a stale inProgress row.
    if (next.terminalTurnId && next.terminalTurnId !== next.activeTurnId
      && (next.terminalTurnId !== previous?.terminalTurnId || previous?.activeTurnId === next.terminalTurnId)) {
      const params = asRecord(observation.notification?.params)
      const rawStatus = readString(asRecord(params?.turn)?.status) || readString(params?.status)
      const status = rawStatus === 'interrupted' || next.state === 'canceled' ? 'interrupted'
        : rawStatus === 'failed' || next.state === 'failed' ? 'failed' : 'completed'
      setPersistedMessagesForThread(threadId, settleTurnMessages(persistedMessagesByThreadId.value[threadId] ?? [], next.terminalTurnId, status))
      for (const source of [liveAgentMessagesByThreadId, liveCommandsByThreadId, livePlanMessagesByThreadId, liveFileChangeMessagesByThreadId]) {
        const current = source.value[threadId]
        if (!current) continue
        const settled = settleTurnMessages(current, next.terminalTurnId, status)
        if (settled !== current) source.value = { ...source.value, [threadId]: settled }
      }
    }
    // Reducer observations also drive sidebar indicators.  Keeping this
    // invalidation here prevents activity/queue/request notifications from
    // updating only the selected task while other rows retain stale flags.
    applyThreadFlags()
  }

  function isSessionActiveForThread(threadId: string): boolean {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return false
    const snapshot = taskSnapshotsByThreadId.value[normalizedThreadId]
    if (snapshot) {
      return ['starting', 'running', 'waiting_approval', 'waiting_user_input', 'steering'].includes(snapshot.state)
    }
    return inProgressById.value[normalizedThreadId] === true
  }

  function updateTaskQueueSnapshot(threadId: string, queue: QueuedMessage[]): void {
    const rows = queue ?? []
    updateTaskSnapshot({
      threadId,
      queue: {
        depth: rows.length,
        oldestQueuedAt: rows.length > 0 ? new Date().toISOString() : null,
        clientIds: [],
      },
      // `queued` is an active task-center state for send/stop affordances,
      // but it is not an active Codex turn.  Feeding it back as
      // `inProgress:true` would turn an emptied queue into `running`.
      inProgress: isSessionActiveForThread(threadId),
    })
  }

  /**
   * Refresh the send decision when a browser still has an optimistic active
   * bit.  A desktop writer can finish in another process without emitting a
   * notification to this browser, so the legacy map may incorrectly route a
   * normal message into the queue.  The bridge's live snapshot includes the
   * authoritative session-file marker and queue depth.
   */
  async function refreshTaskStateBeforeSend(threadId: string): Promise<boolean | null> {
    const snapshot = taskSnapshotsByThreadId.value[threadId]
    const localStateLooksBusy = isTaskActiveForThread(threadId)
      || (snapshot?.queueDepth ?? 0) > 0
    if (!localStateLooksBusy) return null

    let detail: ThreadLiveState
    try {
      detail = await getThreadLiveState(threadId)
    } catch {
      return null
    }

    // A diagnostic fallback can carry `inProgress: false` without a complete
    // session read.  Do not let that transient envelope start a second turn.
    if (detail.liveStateError || detail.sessionActivityKnown !== true) return null
    if (selectedThreadId.value !== threadId) return null

    const queueDepth = typeof detail.queueDepth === 'number'
      ? Math.max(0, Math.trunc(detail.queueDepth))
      : undefined
    updateTaskSnapshot({
      threadId,
      inProgress: detail.inProgress,
      activeTurnId: detail.activeTurnId,
      terminalTurnId: detail.terminalTurnId,
      activeRequest: detail.activeRequest,
      writerClient: detail.writerClient,
      streamCursor: detail.streamCursor ?? undefined,
      revision: detail.sessionRevision,
      terminalState: detail.taskState === 'completed' || detail.taskState === 'failed' || detail.taskState === 'canceled'
        ? detail.taskState : undefined,
      terminalError: detail.error ?? undefined,
      ...(queueDepth === undefined
        ? {}
        : {
          queue: {
            depth: queueDepth,
            oldestQueuedAt: null,
            clientIds: [],
          },
        }),
    })
    if (detail.taskState) {
      const current = taskSnapshotsByThreadId.value[threadId]
      if (current) {
        taskSnapshotsByThreadId.value = {
          ...taskSnapshotsByThreadId.value,
          [threadId]: {
            ...current,
            state: detail.taskState,
            terminalTurnId: detail.terminalTurnId || current.terminalTurnId,
            currentActivity: detail.currentActivity ?? current.currentActivity,
            queueDepth: queueDepth ?? current.queueDepth,
            activeRequest: detail.activeRequest === undefined ? current.activeRequest : detail.activeRequest,
            writerClient: detail.writerClient === undefined ? current.writerClient : detail.writerClient,
            startedAt: detail.startedAt === undefined ? current.startedAt : detail.startedAt,
            finishedAt: detail.finishedAt === undefined ? current.finishedAt : detail.finishedAt,
            timeline: detail.timeline ?? current.timeline,
          },
        }
        // This path is reached before the legacy in-progress map is updated;
        // refresh derived sidebar flags immediately so every thread reflects
        // the same authoritative live snapshot, even when the boolean itself
        // did not change.
        applyThreadFlags()
      }
    }
    setThreadInProgress(threadId, detail.inProgress)

    const waitingForInput = detail.taskState === 'waiting_approval' || detail.taskState === 'waiting_user_input'
    return detail.inProgress || waitingForInput || detail.taskState === 'queued' || (queueDepth ?? 0) > 0
  }

  const selectedLiveOverlay = computed<UiLiveOverlay | null>(() => {
    const threadId = selectedThreadId.value
    if (!threadId) return null

    const taskSnapshot = taskSnapshotsByThreadId.value[threadId]
    const taskIsActive = taskSnapshot
      ? ['starting', 'running', 'waiting_approval', 'waiting_user_input', 'steering'].includes(taskSnapshot.state)
      : false
    const isInProgress = taskSnapshot ? taskIsActive : isTaskActiveForThread(threadId)
    const activity = taskSnapshot?.currentActivity && taskSnapshot.currentActivity.kind !== 'idle'
      ? { label: taskSnapshot.currentActivity.label, details: taskSnapshot.currentActivity.details }
      : isInProgress ? turnActivityByThreadId.value[threadId] : undefined
    const reasoningText = isInProgress
      ? (liveReasoningTextByThreadId.value[threadId] ?? '').trim()
      : ''
    const liveErrorText = (turnErrorByThreadId.value[threadId]?.message ?? '').trim()
    const snapshotErrorText = (!isInProgress ? taskSnapshot?.error : null)?.trim() ?? ''
    let latestPersistedTurnErrorText = ''
    if (!isInProgress && liveErrorText) {
      const persistedMessages = persistedMessagesByThreadId.value[threadId] ?? []
      for (let index = persistedMessages.length - 1; index >= 0; index -= 1) {
        const message = persistedMessages[index]
        if (message.messageType !== 'turnError') continue
        latestPersistedTurnErrorText = normalizeMessageText(message.text)
        break
      }
    }
    const effectiveLiveErrorText = liveErrorText || snapshotErrorText
    const errorText =
      !isInProgress && effectiveLiveErrorText && latestPersistedTurnErrorText === effectiveLiveErrorText
        ? ''
        : effectiveLiveErrorText

    // A failed snapshot carries an error activity for the task timeline.  If
    // the same failure is already persisted in the conversation, suppress
    // the transient overlay as well; otherwise the activity label alone
    // would keep an empty error card visible forever.
    if (!isInProgress && taskSnapshot?.state === 'failed' && !errorText) return null

    if (taskSnapshot && taskIsActive && !activity && !reasoningText && !errorText) {
      return {
        activityLabel: taskSnapshot.currentActivity.label || 'Thinking',
        activityDetails: taskSnapshot.currentActivity.details,
        reasoningText: '',
        errorText: '',
      }
    }

    if (!isInProgress && !activity && !reasoningText && !errorText) return null
    return {
      activityLabel: activity?.label || 'Thinking',
      activityDetails: activity?.details ?? [],
      reasoningText,
      errorText,
    }
  })
  const selectedTurnRetryState = computed<TurnRetryState | null>(() => {
    const threadId = selectedThreadId.value
    return threadId ? turnRetryByThreadId.value[threadId] ?? null : null
  })
  const codexQuota = computed<UiRateLimitSnapshot | null>(() => codexRateLimit.value)
  const selectedThreadTokenUsage = computed<UiThreadTokenUsage | null>(() => {
    const threadId = selectedThreadId.value
    if (!threadId) return null
    return threadTokenUsageByThreadId.value[threadId] ?? null
  })
  const messages = computed<UiMessage[]>(() => {
    const threadId = selectedThreadId.value
    if (!threadId) return []

    const persisted = persistedMessagesByThreadId.value[threadId] ?? []
    const livePlan = livePlanMessagesByThreadId.value[threadId] ?? []
    const liveAgent = liveAgentMessagesByThreadId.value[threadId] ?? []
    const liveCommands = liveCommandsByThreadId.value[threadId] ?? []
    const liveFileChanges = liveFileChangeMessagesByThreadId.value[threadId] ?? []
    const combined = [...persisted, ...livePlan, ...liveCommands, ...liveFileChanges, ...liveAgent]

    const summary = turnSummaryByThreadId.value[threadId]
    if (!summary) return combined
    return insertTurnSummaryMessage(combined, summary)
  })
  const selectedForkStatusByTurnId = computed<Record<string, ThreadForkStatus>>(() => {
    const threadId = selectedThreadId.value.trim()
    if (!threadId) return {}
    const prefix = `${threadId}\u0000`
    const next: Record<string, ThreadForkStatus> = {}
    for (const [key, status] of Object.entries(forkStatusByKey.value)) {
      if (!key.startsWith(prefix)) continue
      const turnId = key.slice(prefix.length)
      if (turnId) next[turnId] = status
    }
    return next
  })
  const hasMoreOlderMessages = computed(() => {
    const threadId = selectedThreadId.value
    return threadId ? hasMoreOlderMessagesByThreadId.value[threadId] === true : false
  })
  const deferAutoLoadPersistedAbove = computed(() => selectedTaskSnapshot.value?.fullHydrationDeferred === true)
  const isLoadingOlderMessages = computed(() => {
    const threadId = selectedThreadId.value
    return threadId ? loadingOlderMessagesByThreadId.value[threadId] === true : false
  })

  function getFirstPersistedTurnId(threadId: string): string {
    const persisted = persistedMessagesByThreadId.value[threadId] ?? []
    for (const message of persisted) {
      const turnId = message.turnId?.trim() ?? ''
      if (turnId) return turnId
    }
    return ''
  }

  function modelContext(threadId: string): string {
    const id = toThreadContextId(threadId)
    return isNewThreadContextId(id) ? toProviderModelContextId(activeProviderId.value) : id
  }

  function readModelIdForThread(threadId: string): string {
    const provider = readProviderIdForThread(threadId)
    const choices = modelIdsByProvider.value[provider]
    const selected = normalizeStoredModelId(selectedModelIdByContext.value[modelContext(threadId)])
    const preferred = normalizeStoredModelId(selectedModelIdByContext.value[toProviderModelContextId(provider)])
    const candidates = [selected, preferred].filter(Boolean)
    if (!choices) return candidates.find(id => latestModelIds([id]).length) ?? ''
    return candidates.find(id => choices.includes(id)) ?? choices[0] ?? ''
  }

  function readProviderIdForThread(threadId: string): string {
    const id = toThreadContextId(threadId)
    return normalizeProviderContextId(isNewThreadContextId(id)
      ? activeProviderId.value
      : threadModelProviderByThreadId.value[id] ?? activeProviderId.value)
  }

  function speedMode(settings: ModelSettings): SpeedMode {
    return settings.serviceTier === 'priority' || settings.serviceTier === 'fast' ? 'fast' : 'standard'
  }

  function speedStatusForThread(threadId: string) {
    return speedStatusByContext.value[modelContext(threadId)] ?? 'idle'
  }

  function readSettings(threadId: string): ModelSettings {
    const model = readModelIdForThread(threadId)
    const capabilities = modelCapabilities.value[model]
    const context = modelContext(threadId)
    const preferences = threadPreferences.value[context]
    const requested = preferences?.effort || defaultEffort.value
    const effort = compatibleEffort(requested === 'persistent' && !capabilities?.efforts.includes('persistent')
      ? previousEffort.get(context) ?? 'medium' : requested, capabilities)
    // A missing tier inherits the server's default. New drafts explicitly opt out of Fast.
    let tier = preferences?.serviceTier
    if (tier === undefined) {
      if (isNewThreadContextId(toThreadContextId(threadId))) tier = null
      else if (defaultSpeed.value === 'fast') tier = capabilities?.fastTier
    }
    const isFast = tier === 'fast' || tier === 'priority'
    const serviceTier = isFast && capabilities ? capabilities.fastTier ?? null : tier
    return { model, effort, ...(serviceTier !== undefined ? { serviceTier } : {}) }
  }

  function rememberModel(threadId: string, modelId: string): void {
    const key = modelContext(threadId)
    if (!modelId || selectedModelIdByContext.value[key] === modelId) return
    const next = cloneStringKeyedRecord(selectedModelIdByContext.value)
    next[key] = modelId
    if (isNewThreadContextId(toThreadContextId(threadId))) delete next[NEW_THREAD_COLLABORATION_MODE_CONTEXT]
    selectedModelIdByContext.value = next
    saveSelectedModelMap(next)
  }

  function setThreadModelId(threadId: string, modelId: string): void {
    if (threadId && latestModelIds([modelId]).length) rememberModel(threadId, modelId)
  }

  function setSelectedThreadId(nextThreadId: string, options: { persist?: boolean } = {}): void {
    if (selectedThreadId.value === nextThreadId) return
    selectedThreadId.value = nextThreadId
    if (options.persist !== false) {
      saveSelectedThreadId(nextThreadId)
    }
    selectedCollaborationMode.value = readSelectedCollaborationMode(
      selectedCollaborationModeByContext.value,
      nextThreadId,
    )
    activeReasoningItemId = ''
    liveAgentMessagePhaseById.clear()
    shouldAutoScrollOnNextAgentEvent = false
  }

  function receiveSettings(threadId: string, data: {
    model?: string; modelProvider?: string; reasoningEffort?: unknown; serviceTier?: string | null
  }): void {
    if (data.modelProvider) setThreadModelProviderId(threadId, data.modelProvider)
    if (data.model) setThreadModelId(threadId, data.model)
    const effort = normalizeReasoningEffort(data.reasoningEffort)
    if (!effort && data.serviceTier === undefined) return
    const previous = threadPreferences.value[threadId]
    if (data.serviceTier !== undefined && speedStatusByContext.value[threadId] === 'failed') {
      delete speedStatusByContext.value[threadId]
    }
    if (effort === 'persistent' && previous?.effort && previous.effort !== 'persistent') {
      previousEffort.set(threadId, previous.effort)
    }
    threadPreferences.value[threadId] = {
      effort: effort || previous?.effort || '',
      serviceTier: data.serviceTier !== undefined ? data.serviceTier : previous?.serviceTier,
    }
  }

  function changeSettings(threadId: string, next: ModelSettings): Promise<void> {
    const key = modelContext(threadId)
    const before = readSettings(threadId)
    if (!next.model || !next.effort || speedStatusByContext.value[key] === 'saving') return Promise.resolve()
    if (before.model !== next.model) delete speedStatusByContext.value[key]
    if (next.effort === 'persistent' && before.effort && before.effort !== 'persistent') {
      previousEffort.set(key, before.effort)
    }
    rememberModel(threadId, next.model)
    threadPreferences.value[key] = { effort: next.effort, serviceTier: next.serviceTier }
    if (isNewThreadContextId(toThreadContextId(threadId))) return Promise.resolve()

    // Serialize rapid selections per thread, never across unrelated chats.
    const revision = (settingsRevision.get(key) ?? 0) + 1
    settingsRevision.set(key, revision)
    const write = (pendingSettings.get(key) ?? Promise.resolve()).then(async () => {
      if (settingsRevision.get(key) !== revision) return
      try {
        await updateThreadModelSettings(key, next)
      } catch (cause) {
        if (settingsRevision.get(key) !== revision) return
        error.value = cause instanceof Error ? cause.message : 'Failed to update thread settings'
        // Older servers still accept the selection on turn/start.
      }
    }).finally(() => {
      if (pendingSettings.get(key) === write) pendingSettings.delete(key)
    })
    pendingSettings.set(key, write)
    return write
  }

  function setSelectedModelIdForThread(threadId: string, model: string): void {
    if (!modelIdsByProvider.value[readProviderIdForThread(threadId)]?.includes(model)) return
    const current = readSettings(threadId)
    if (current.model === model) return
    const capabilities = modelCapabilities.value[model]
    const effort = current.effort === 'persistent' && !capabilities?.efforts.includes('persistent')
      ? previousEffort.get(modelContext(threadId)) ?? 'medium' : current.effort
    void changeSettings(threadId, {
      model,
      effort: compatibleEffort(effort, capabilities),
      serviceTier: speedMode(current) === 'fast' ? capabilities?.fastTier ?? null : current.serviceTier,
    })
  }

  function setSelectedModelId(modelId: string): void {
    setSelectedModelIdForThread(selectedThreadId.value, modelId)
  }

  function setThreadModelProviderId(threadId: string, providerId: string): void {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return

    const normalizedProviderId = normalizeProviderContextId(providerId)
    if (normalizedProviderId) {
      threadModelProviderByThreadId.value = {
        ...threadModelProviderByThreadId.value,
        [normalizedThreadId]: normalizedProviderId,
      }
    } else if (threadModelProviderByThreadId.value[normalizedThreadId]) {
      threadModelProviderByThreadId.value = omitKey(threadModelProviderByThreadId.value, normalizedThreadId)
    }
  }

  function setThreadTokenUsage(threadId: string, usage: UiThreadTokenUsage | null): void {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return

    if (!usage) {
      if (!(normalizedThreadId in threadTokenUsageByThreadId.value)) return
      threadTokenUsageByThreadId.value = omitKey(threadTokenUsageByThreadId.value, normalizedThreadId)
      saveThreadTokenUsageMap(threadTokenUsageByThreadId.value)
      return
    }

    const current = threadTokenUsageByThreadId.value[normalizedThreadId]
    if (current && JSON.stringify(current) === JSON.stringify(usage)) return

    threadTokenUsageByThreadId.value = {
      ...threadTokenUsageByThreadId.value,
      [normalizedThreadId]: usage,
    }
    saveThreadTokenUsageMap(threadTokenUsageByThreadId.value)
  }

  function setSelectedCollaborationMode(mode: CollaborationModeKind): void {
    const nextMode: CollaborationModeKind = mode === 'plan' ? 'plan' : 'default'
    const contextId = toThreadContextId(selectedThreadId.value)
    const currentMode = readSelectedCollaborationMode(selectedCollaborationModeByContext.value, selectedThreadId.value)
    if (currentMode === nextMode && selectedCollaborationMode.value === nextMode) return
    selectedCollaborationMode.value = nextMode
    selectedCollaborationModeByContext.value = writeSelectedCollaborationModeForContext(
      selectedCollaborationModeByContext.value,
      contextId,
      nextMode,
    )
    saveSelectedCollaborationModeMap(selectedCollaborationModeByContext.value)
  }

  function setSelectedCollaborationModeForThread(threadId: string, mode: CollaborationModeKind): void {
    const nextMode = mode === 'plan' ? 'plan' : 'default'
    selectedCollaborationModeByContext.value = writeSelectedCollaborationModeForContext(
      selectedCollaborationModeByContext.value,
      threadId,
      nextMode,
    )
    if (threadId.trim() === selectedThreadId.value) {
      selectedCollaborationMode.value = nextMode
    }
    saveSelectedCollaborationModeMap(selectedCollaborationModeByContext.value)
  }

  function setCodexRateLimit(nextSnapshot: UiRateLimitSnapshot | null): void {
    codexRateLimit.value = nextSnapshot
  }

  function setPendingTurnRequest(threadId: string, request: PendingTurnRequest): void {
    pendingTurnRequestByThreadId.value = {
      ...pendingTurnRequestByThreadId.value,
      [threadId]: request,
    }
  }

  function isRetryableTurnError(message: string): boolean {
    return isRetryableTurnErrorMessage(message)
  }

  function stopTurnRetryTickerIfIdle(): void {
    if (turnRetryByThreadId.value && Object.keys(turnRetryByThreadId.value).length === 0 && turnRetryTicker !== null) {
      clearInterval(turnRetryTicker)
      turnRetryTicker = null
    }
  }

  function clearTurnRetry(threadId: string): void {
    const timer = turnRetryTimerByThreadId.get(threadId)
    if (timer !== undefined) clearTimeout(timer)
    turnRetryTimerByThreadId.delete(threadId)
    if (turnRetryByThreadId.value[threadId]) {
      turnRetryByThreadId.value = omitKey(turnRetryByThreadId.value, threadId)
    }
    stopTurnRetryTickerIfIdle()
  }

  function ensureTurnRetryTicker(): void {
    if (turnRetryTicker !== null) return
    turnRetryTicker = setInterval(() => {
      const now = Date.now()
      let changed = false
      const next = { ...turnRetryByThreadId.value }
      for (const [threadId, state] of Object.entries(next)) {
        const remainingSeconds = Math.max(0, Math.ceil((state.retryAtMs - now) / 1000))
        if (remainingSeconds !== state.remainingSeconds) {
          next[threadId] = { ...state, remainingSeconds }
          changed = true
        }
      }
      if (changed) turnRetryByThreadId.value = next
      stopTurnRetryTickerIfIdle()
    }, 250)
  }

  function isActiveThreadWriterConflict(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error ?? '')
    const normalized = message.toLowerCase()
    return normalized.includes('already has an active writer')
      || normalized.includes('already has a live local writer')
      || normalized.includes('failed to acquire thread writer lock')
      || normalized.includes('failed to acquire thread writer coordination lock')
  }

  /**
   * A browser can have an optimistic/old activity snapshot and attempt a
   * direct turn/start while Desktop still owns the thread writer.  Normal
   * sends must not be dropped in that race: persist the pending request in the
   * shared queue and let the backend drain it once the writer is available.
   */
  async function queuePendingTurnAfterWriterConflict(threadId: string): Promise<boolean> {
    const pending = pendingTurnRequestByThreadId.value[threadId]
    if (!pending) return false

    const queuedMessage: QueuedMessage = {
      id: `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      text: pending.text,
      imageUrls: [...pending.imageUrls],
      skills: pending.skills.map((skill) => ({ ...skill })),
      fileAttachments: pending.fileAttachments.map((file) => ({ ...file })),
      model: pending.model,
      effort: pending.effort,
      serviceTier: pending.serviceTier,
      collaborationMode: pending.collaborationMode,
      createdAtIso: new Date().toISOString(),
      sourceClientId: queueClientId,
      status: 'queued',
      attempts: 0,
      lastError: '',
    }

    const mutationVersion = nextQueueMutationVersion(threadId)
    try {
      const result = await enqueueThreadMessage(threadId, queuedMessage)
      const isCurrentMutation = (queueMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion
      if (isCurrentMutation) {
        queuedMessagesByThreadId.value = {
          ...queuedMessagesByThreadId.value,
          [threadId]: result.queue,
        }
        updateTaskQueueSnapshot(threadId, result.queue)
      } else {
        // A newer local queue operation won the race while the writer
        // conflict was being converted into a queued message.  Reconcile
        // instead of letting this older response roll the queue back.
        void processQueuedMessages(threadId)
      }
      if (isCurrentMutation) {
        setTurnActivityForThread(threadId, {
          label: 'Queued',
          details: ['Desktop is still using this task; it will start automatically afterward.'],
        })
        setTurnErrorForThread(threadId, null)
      }
      pendingThreadMessageRefresh.add(threadId)
      return true
    } catch {
      // Preserve the original writer error when queue persistence itself is
      // unavailable; the caller will surface that error to the user.
      return false
    }
  }

  function clearPendingTurnRequest(threadId: string): void {
    if (!pendingTurnRequestByThreadId.value[threadId]) return
    pendingTurnRequestByThreadId.value = omitKey(pendingTurnRequestByThreadId.value, threadId)
  }



  async function retryPendingTurn(threadId: string): Promise<void> {
    const state = turnRetryByThreadId.value[threadId]
    const pending = pendingTurnRequestByThreadId.value[threadId]
    if (!state || !pending || retryInFlightThreadIds.has(threadId)) return

    clearTurnRetry(threadId)
    setTurnActivityForThread(threadId, {
      label: 'Retrying',
      details: [`Attempt ${state.attempt} of ${state.maxAttempts}`],
    })
    setThreadInProgress(threadId, true)
    setTurnErrorForThread(threadId, null)
    retryInFlightThreadIds.add(threadId)

    try {
      // A failed turn normally leaves its user message in the session. Roll
      // back only when that exact failed turn is present; never remove a
      // newer turn written by Desktop while we were waiting.
      const failedTurnId = state.turnId
      if (failedTurnId) {
        const persisted = persistedMessagesByThreadId.value[threadId] ?? []
        if (persisted.some((message) => message.turnId === failedTurnId)) {
          const rolledBackMessages = await rollbackThread(threadId, 1)
          setPersistedMessagesForThread(threadId, rolledBackMessages)
          clearLivePlansForThread(threadId)
          setLiveAgentMessagesForThread(threadId, [])
          clearLiveReasoningForThread(threadId)
          if (liveCommandsByThreadId.value[threadId]) {
            liveCommandsByThreadId.value = omitKey(liveCommandsByThreadId.value, threadId)
          }
        }
      }
      await startTurnForThread(
        threadId,
        pending.text,
        pending.imageUrls,
        pending.skills,
        pending.fileAttachments,
        pending.collaborationMode,
        true,
        state.attempt,
        pending,
      )
      scheduleRateLimitRefresh()
      pendingThreadMessageRefresh.add(threadId)
      await syncFromNotifications()
    } catch (unknownError) {
      const errorMessage = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      scheduleTurnRetry(threadId, errorMessage)
      setThreadInProgress(threadId, false)
      setTurnActivityForThread(threadId, null)
      setTurnErrorForThread(threadId, errorMessage)
      if (!isRetryableTurnError(errorMessage)) {
        clearPendingTurnRequest(threadId)
      }
    } finally {
      retryInFlightThreadIds.delete(threadId)
    }
  }

  function scheduleTurnRetry(threadId: string, message: string, failedTurnId = ''): void {
    if (!isRetryableTurnError(message)) return
    const pending = pendingTurnRequestByThreadId.value[threadId]
    if (!pending || turnRetryByThreadId.value[threadId]) return
    const attempt = Math.max(1, (pending.retryAttempt ?? 0) + 1)
    if (attempt > AUTO_RETRY_DELAYS_MS.length) {
      clearPendingTurnRequest(threadId)
      setTurnActivityForThread(threadId, null)
      return
    }
    const delayMs = AUTO_RETRY_DELAYS_MS[attempt - 1] ?? AUTO_RETRY_DELAYS_MS[AUTO_RETRY_DELAYS_MS.length - 1]
    const retryAtMs = Date.now() + delayMs
    const state: TurnRetryState & { turnId?: string } = {
      threadId,
      attempt,
      maxAttempts: AUTO_RETRY_DELAYS_MS.length,
      retryAtMs,
      remainingSeconds: Math.ceil(delayMs / 1000),
      error: message,
      phase: 'scheduled',
      turnId: failedTurnId || undefined,
    }
    setPendingTurnRequest(threadId, { ...pending, retryAttempt: attempt })
    turnRetryByThreadId.value = { ...turnRetryByThreadId.value, [threadId]: state }
    setTurnActivityForThread(threadId, {
      label: 'Retrying soon',
      details: [`Automatic retry in ${state.remainingSeconds}s`],
    })
    ensureTurnRetryTicker()
    const timer = setTimeout(() => {
      turnRetryTimerByThreadId.delete(threadId)
      void retryPendingTurn(threadId)
    }, delayMs)
    turnRetryTimerByThreadId.set(threadId, timer)
  }

  async function retrySelectedThreadNow(threadId = selectedThreadId.value): Promise<void> {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return
    const state = turnRetryByThreadId.value[normalizedThreadId]
    if (state) {
      await retryPendingTurn(normalizedThreadId)
      return
    }
    const pending = pendingTurnRequestByThreadId.value[normalizedThreadId]
    const message = turnErrorByThreadId.value[normalizedThreadId]?.message ?? ''
    if (pending && message && isRetryableTurnError(message)) {
      scheduleTurnRetry(normalizedThreadId, message)
      await retryPendingTurn(normalizedThreadId)
    }
  }

  function setSelectedReasoningEffort(effort: ReasoningEffort | '', threadId = selectedThreadId.value): void {
    const current = readSettings(threadId)
    const capabilities = modelCapabilities.value[current.model]
    if (!effort || !availableEfforts(capabilities).includes(effort)) return
    const selected = current.effort === 'persistent' && effort === 'persistent'
      ? compatibleEffort(previousEffort.get(modelContext(threadId)) ?? 'medium', capabilities)
      : effort
    void changeSettings(threadId, { ...current, effort: selected })
  }

  async function updateSelectedSpeedMode(mode: SpeedMode, threadId = selectedThreadId.value): Promise<void> {
    const key = modelContext(threadId)
    const current = readSettings(threadId)
    const tier = modelCapabilities.value[current.model]?.fastTier
    if (!tier || speedStatusByContext.value[key] === 'saving' || speedMode(current) === mode) return
    const serviceTier = mode === 'fast' ? tier : null
    if (isNewThreadContextId(toThreadContextId(threadId))) {
      // Drafts have no server thread yet. The first turn carries this choice.
      threadPreferences.value[key] = { effort: threadPreferences.value[key]?.effort ?? '', serviceTier }
      return
    }

    speedStatusByContext.value[key] = 'saving'
    try {
      // Finish an earlier model/effort write first, then patch just the tier.
      // Keep showing the last confirmed value until the server acknowledges it.
      const pending = pendingSettings.get(key)
      if (pending) await pending
      const revision = settingsRevision.get(key) ?? 0
      await updateThreadModelSettings(key, { serviceTier })
      if ((settingsRevision.get(key) ?? 0) === revision) {
        settingsRevision.set(key, revision + 1)
        receiveSettings(key, { serviceTier })
      }
    } catch {
      speedStatusByContext.value[key] = 'failed'
    } finally {
      if (speedStatusByContext.value[key] === 'saving') delete speedStatusByContext.value[key]
    }
  }

  async function refreshCollaborationModes(): Promise<void> {
    try {
      const modes = await getAvailableCollaborationModes()
      availableCollaborationModes.value = modes
      if (!modes.some((mode) => mode.value === selectedCollaborationMode.value)) {
        setSelectedCollaborationMode('default')
      }
    } catch {
      // Keep the last known collaboration mode choices on transient failures.
    }
  }

  function buildPendingTurnDetails(
    modelId: string,
    effort: ReasoningEffort | '',
    collaborationMode: CollaborationModeKind = selectedCollaborationMode.value,
  ): string[] {
    const modelLabel = modelId.trim() || 'default'
    const effortLabel = effort || 'default'
    const modeLabel = collaborationMode === 'plan' ? 'Plan' : 'Default'
    const speedLabel = selectedSpeedMode.value === 'fast' ? 'Fast' : 'Standard'
    return [`Mode: ${modeLabel}`, `Model: ${modelLabel}`, `Thinking: ${effortLabel}`, `Speed: ${speedLabel}`]
  }

  async function refreshModelPreferences(options?: { providerChanged?: boolean; includeProviderModels?: boolean }): Promise<void> {
    const revision = ++modelRefresh
    if (options?.providerChanged) {
      invalidateModelCatalog()
      modelIdsByProvider.value = {}
      modelCapabilities.value = {}
    }
    // Provider-backed menus must not wait for the official capability list.
    void getModelCapabilities().then(models => {
      if (revision !== modelRefresh) return
      modelCapabilities.value = Object.fromEntries(models.map(model => [model.id, model]))
    }).catch(() => { /* Legacy servers can still use the basic effort options. */ })
    try {
      const config = await getCurrentModelConfig()
      if (revision !== modelRefresh) return
      const provider = normalizeProviderContextId(config.providerId)
      activeProviderId.value = provider
      // Sustained execution is an explicit choice, never a fallback for another thread.
      defaultEffort.value = config.reasoningEffort && config.reasoningEffort !== 'persistent'
        ? config.reasoningEffort : 'medium'
      defaultSpeed.value = config.speedMode
      const target = readProviderIdForThread(selectedThreadId.value)
      const providerBacked = target !== 'codex'
      const ids = await getAvailableModelIds({
        includeProviderModels: providerBacked || options?.includeProviderModels !== false,
        requireProviderModels: providerBacked,
        providerId: providerBacked ? target : undefined,
      })
      if (revision !== modelRefresh) return
      const configured = config.model.trim()
      if (provider !== target && !modelIdsByProvider.value[provider]) {
        const defaults = latestModelIds([configured])
        if (defaults.length) {
          modelIdsByProvider.value[provider] = defaults
          rememberModel('', configured)
        }
      }
      const choices = latestModelIds(ids.length || target !== provider ? ids : [configured])
      modelIdsByProvider.value[target] = choices
      if (target === provider && choices.length) {
        const saved = selectedModelIdByContext.value[toProviderModelContextId(provider)]
        const preferred = [saved, configured].find(id => choices.includes(id))
        rememberModel('', preferred ?? choices[0])
      }
      codexCliMissingError.value = ''
    } catch (cause) {
      if (revision !== modelRefresh) return
      codexCliMissingError.value = isCodexCliMissingError(cause) ? CODEX_CLI_MISSING_MESSAGE : ''
    }
  }

  async function refreshRateLimits(): Promise<void> {
    if (rateLimitRefreshPromise) {
      await rateLimitRefreshPromise
      return
    }

    rateLimitRefreshPromise = (async () => {
      try {
        const snapshot = await getAccountRateLimits()
        setCodexRateLimit(snapshot)
        accountRateLimitSnapshots.value = snapshot ? [snapshot] : []
      } catch {
        // Keep the last known rate-limit state if the endpoint is temporarily unavailable.
      } finally {
        rateLimitRefreshPromise = null
      }
    })()

    await rateLimitRefreshPromise
  }

  function scheduleRateLimitRefresh(): void {
    if (typeof window === 'undefined') {
      void refreshRateLimits()
      return
    }

    if (rateLimitRefreshTimer !== null) {
      window.clearTimeout(rateLimitRefreshTimer)
    }

    rateLimitRefreshTimer = window.setTimeout(() => {
      rateLimitRefreshTimer = null
      void refreshRateLimits()
    }, RATE_LIMIT_REFRESH_DEBOUNCE_MS)
  }

  function clearDelayedTurnSync(threadId: string): void {
    if (!threadId || typeof window === 'undefined') return
    const timerId = delayedTurnSyncTimerByThreadId.get(threadId)
    if (timerId === undefined) return
    window.clearTimeout(timerId)
    delayedTurnSyncTimerByThreadId.delete(threadId)
  }

  function scheduleDelayedTurnSync(threadId: string): void {
    if (!threadId || typeof window === 'undefined') return
    clearDelayedTurnSync(threadId)
    const timerId = window.setTimeout(() => {
      delayedTurnSyncTimerByThreadId.delete(threadId)
      pendingThreadMessageRefresh.add(threadId)
      void syncFromNotifications()
    }, TURN_START_FOLLOW_UP_SYNC_DELAY_MS)
    delayedTurnSyncTimerByThreadId.set(threadId, timerId)
  }

  function applyCachedTitlesToGroups(groups: UiProjectGroup[]): UiProjectGroup[] {
    const titles = threadTitleById.value
    if (Object.keys(titles).length === 0) return groups
    return groups.map((group) => ({
      projectName: group.projectName,
      threads: group.threads.map((thread) => {
        const cached = titles[thread.id]
        return cached ? { ...thread, title: cached } : thread
      }),
    }))
  }

  function getThreadPendingRequests(threadId: string): UiServerRequest[] {
    if (!threadId) return []
    return Array.isArray(pendingServerRequestsByThreadId.value[threadId])
      ? pendingServerRequestsByThreadId.value[threadId]
      : []
  }

  function isApprovalRequestMethod(method: string): boolean {
    return (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval' ||
      method === 'item/permissions/requestApproval' ||
      method === 'execCommandApproval' ||
      method === 'applyPatchApproval'
    )
  }

  function readPendingRequestState(requests: UiServerRequest[]): UiPendingRequestState | null {
    if (requests.some((request) => isApprovalRequestMethod(request.method))) {
      return 'approval'
    }
    return requests.length > 0 ? 'response' : null
  }

  function applyThreadFlags(): void {
    const withTitles = applyCachedTitlesToGroups(sourceGroups.value)
    const flaggedGroups: UiProjectGroup[] = withTitles.map((group) => ({
      projectName: group.projectName,
      threads: group.threads.map((thread) => {
        // Prefer the reducer-backed task state when available.  The legacy
        // inProgress map is still used as a compatibility fallback, but it
        // can otherwise retain an optimistic active bit after an external
        // desktop writer has already completed the session.
        const taskSnapshot = taskSnapshotsByThreadId.value[thread.id]
        const inProgress = taskSnapshot
          ? ACTIVE_TASK_STATES.has(taskSnapshot.state)
          : isTaskActiveForThread(thread.id)
        const pendingRequestState = readPendingRequestState(getThreadPendingRequests(thread.id))
        const isSelected = selectedThreadId.value === thread.id
        const unreadByEvent = eventUnreadByThreadId.value[thread.id] === true
        const unreadByTime = isThreadUnreadByLastRead(
          thread.updatedAtIso,
          readStateByThreadId.value[thread.id],
          unreadCutoffIso.value,
        )
        const unread = !isSelected && !inProgress && (unreadByEvent || unreadByTime)

        return {
          ...thread,
          inProgress,
          unread,
          pendingRequestState,
        }
      }),
    }))
    projectGroups.value = mergeThreadGroups(projectGroups.value, flaggedGroups)
  }

  function insertOptimisticThread(threadId: string, cwd: string, firstMessageText: string): void {
    const nowIso = new Date().toISOString()
    const normalizedCwd = normalizePathForUi(cwd)
    const projectName = toProjectName(normalizedCwd)
    const nextThread: UiThread = {
      id: threadId,
      title: toOptimisticThreadTitle(firstMessageText),
      projectName,
      cwd: normalizedCwd,
      hasWorktree: normalizedCwd.includes('/.codex/worktrees/') || normalizedCwd.includes('/.git/worktrees/'),
      createdAtIso: nowIso,
      updatedAtIso: nowIso,
      preview: firstMessageText,
      unread: false,
      inProgress: false,
    }

    const existingGroupIndex = sourceGroups.value.findIndex((group) => group.projectName === projectName)
    if (existingGroupIndex >= 0) {
      const existingGroup = sourceGroups.value[existingGroupIndex]
      const remainingThreads = existingGroup.threads.filter((thread) => thread.id !== threadId)
      const nextGroup: UiProjectGroup = {
        projectName,
        threads: [nextThread, ...remainingThreads],
      }
      const nextGroups = [...sourceGroups.value]
      nextGroups.splice(existingGroupIndex, 1, nextGroup)
      sourceGroups.value = nextGroups
    } else {
      sourceGroups.value = [{ projectName, threads: [nextThread] }, ...sourceGroups.value]
    }

    const nextProjectOrder = mergeProjectOrder(projectOrder.value, sourceGroups.value)
    if (!areStringArraysEqual(projectOrder.value, nextProjectOrder)) {
      projectOrder.value = nextProjectOrder
      saveProjectOrder(projectOrder.value)
    }
    applyThreadFlags()
  }

  function pruneThreadScopedState(flatThreads: UiThread[]): void {
    const activeThreadIds = new Set(flatThreads.map((thread) => thread.id))
    const currentThreadId = selectedThreadId.value.trim()
    if (currentThreadId) {
      activeThreadIds.add(currentThreadId)
    }
    threadPreferences.value = pruneThreadContextStateMap(threadPreferences.value, activeThreadIds)
    speedStatusByContext.value = pruneThreadContextStateMap(speedStatusByContext.value, activeThreadIds)
    for (const id of settingsRevision.keys()) {
      if (!activeThreadIds.has(id) && !pendingSettings.has(id)) settingsRevision.delete(id)
    }
    for (const id of previousEffort.keys()) {
      if (!activeThreadIds.has(id) && !id.startsWith(NEW_THREAD_PROVIDER_MODEL_CONTEXT_PREFIX)) previousEffort.delete(id)
    }
    const nextSelectedModelMap = pruneThreadContextStateMap(selectedModelIdByContext.value, activeThreadIds)
    if (nextSelectedModelMap !== selectedModelIdByContext.value) {
      selectedModelIdByContext.value = nextSelectedModelMap
      saveSelectedModelMap(nextSelectedModelMap)
    }
    const nextSelectedCollaborationModeMap = pruneThreadContextStateMap(
      selectedCollaborationModeByContext.value,
      activeThreadIds,
    )
    if (nextSelectedCollaborationModeMap !== selectedCollaborationModeByContext.value) {
      selectedCollaborationModeByContext.value = nextSelectedCollaborationModeMap
      selectedCollaborationMode.value = readSelectedCollaborationMode(
        nextSelectedCollaborationModeMap,
        selectedThreadId.value,
      )
      saveSelectedCollaborationModeMap(nextSelectedCollaborationModeMap)
    }
    const nextReadState = pruneThreadStateMap(readStateByThreadId.value, activeThreadIds)
    if (nextReadState !== readStateByThreadId.value) {
      readStateByThreadId.value = nextReadState
      saveReadStateMap(nextReadState)
    }
    loadedMessagesByThreadId.value = pruneThreadStateMap(loadedMessagesByThreadId.value, activeThreadIds)
    loadedVersionByThreadId.value = pruneThreadStateMap(loadedVersionByThreadId.value, activeThreadIds)
    loadedSessionRevisionByThreadId.value = pruneThreadStateMap(loadedSessionRevisionByThreadId.value, activeThreadIds)
    resumedThreadById.value = pruneThreadStateMap(resumedThreadById.value, activeThreadIds)
    turnIndexByTurnIdByThreadId.value = pruneThreadStateMap(turnIndexByTurnIdByThreadId.value, activeThreadIds)
    persistedMessagesByThreadId.value = pruneThreadStateMap(persistedMessagesByThreadId.value, activeThreadIds)
    liveAgentMessagesByThreadId.value = pruneThreadStateMap(liveAgentMessagesByThreadId.value, activeThreadIds)
    liveReasoningTextByThreadId.value = pruneThreadStateMap(liveReasoningTextByThreadId.value, activeThreadIds)
    liveCommandsByThreadId.value = pruneThreadStateMap(liveCommandsByThreadId.value, activeThreadIds)
    liveFileChangeMessagesByThreadId.value = pruneThreadStateMap(liveFileChangeMessagesByThreadId.value, activeThreadIds)
    turnSummaryByThreadId.value = pruneThreadStateMap(turnSummaryByThreadId.value, activeThreadIds)
    turnActivityByThreadId.value = pruneThreadStateMap(turnActivityByThreadId.value, activeThreadIds)
    turnErrorByThreadId.value = pruneThreadStateMap(turnErrorByThreadId.value, activeThreadIds)
    activeTurnIdByThreadId.value = pruneThreadStateMap(activeTurnIdByThreadId.value, activeThreadIds)
    interruptBlockedUntilPersistedByThreadId.value = pruneThreadStateMap(
      interruptBlockedUntilPersistedByThreadId.value,
      activeThreadIds,
    )
    threadListedByServerById.value = pruneThreadStateMap(threadListedByServerById.value, activeThreadIds)
    persistedUserMessageByThreadId.value = pruneThreadStateMap(persistedUserMessageByThreadId.value, activeThreadIds)
    threadModelProviderByThreadId.value = pruneThreadStateMap(threadModelProviderByThreadId.value, activeThreadIds)
    threadGoalByThreadId.value = pruneThreadStateMap(threadGoalByThreadId.value, activeThreadIds)
    threadGoalLoadingByThreadId.value = pruneThreadStateMap(threadGoalLoadingByThreadId.value, activeThreadIds)
    threadGoalErrorByThreadId.value = pruneThreadStateMap(threadGoalErrorByThreadId.value, activeThreadIds)
    const nextQueuedMessages = pruneThreadStateMap(queuedMessagesByThreadId.value, activeThreadIds)
    if (nextQueuedMessages !== queuedMessagesByThreadId.value) {
      queuedMessagesByThreadId.value = nextQueuedMessages
      // Queue state is shared by every browser client.  Pruning local
      // component state must never PUT the truncated map back to disk, or a
      // refresh in one client could erase queued work owned by another.
    }
    threadTokenUsageByThreadId.value = pruneThreadStateMap(threadTokenUsageByThreadId.value, activeThreadIds)
    eventUnreadByThreadId.value = pruneThreadStateMap(eventUnreadByThreadId.value, activeThreadIds)
    inProgressById.value = pruneThreadStateMap(inProgressById.value, activeThreadIds)
    taskSnapshotsByThreadId.value = pruneThreadStateMap(taskSnapshotsByThreadId.value, activeThreadIds)
    const keptForkStatuses = Object.entries(forkStatusByKey.value).filter(([key, status]) =>
      status.state === 'creating' || activeThreadIds.has(key.split('\u0000')[0] ?? ''),
    )
    if (keptForkStatuses.length !== Object.keys(forkStatusByKey.value).length) {
      forkStatusByKey.value = Object.fromEntries(keptForkStatuses)
    }
    for (const threadId of queueMutationVersionByThreadId.keys()) {
      if (!activeThreadIds.has(threadId)) queueMutationVersionByThreadId.delete(threadId)
    }
    queueProcessingByThreadId.value = pruneThreadStateMap(queueProcessingByThreadId.value, activeThreadIds)
    for (const threadId of sessionActivityByThreadId.keys()) {
      if (!activeThreadIds.has(threadId)) sessionActivityByThreadId.delete(threadId)
    }
    for (const threadId of lastObservedThreadStatusById.keys()) {
      if (!activeThreadIds.has(threadId)) lastObservedThreadStatusById.delete(threadId)
    }
    for (const threadId of liveStateRetryByThreadId) {
      if (!activeThreadIds.has(threadId)) liveStateRetryByThreadId.delete(threadId)
    }
    for (const threadId of threadGoalMutationVersionByThreadId.keys()) {
      if (!activeThreadIds.has(threadId)) threadGoalMutationVersionByThreadId.delete(threadId)
    }
    for (const threadId of lastThreadGoalLoadAtByThreadId.keys()) {
      if (!activeThreadIds.has(threadId)) lastThreadGoalLoadAtByThreadId.delete(threadId)
    }
    const nextPending: Record<string, UiServerRequest[]> = {}
    for (const [threadId, requests] of Object.entries(pendingServerRequestsByThreadId.value)) {
      if (threadId === GLOBAL_SERVER_REQUEST_SCOPE || activeThreadIds.has(threadId)) {
        nextPending[threadId] = requests
      }
    }
    pendingServerRequestsByThreadId.value = nextPending
  }

  function markThreadAsRead(threadId: string): void {
    const thread = flattenThreads(sourceGroups.value).find((row) => row.id === threadId)
    if (!thread) return

    readStateByThreadId.value = {
      ...readStateByThreadId.value,
      [threadId]: thread.updatedAtIso,
    }
    saveReadStateMap(readStateByThreadId.value)
    if (eventUnreadByThreadId.value[threadId]) {
      eventUnreadByThreadId.value = omitKey(eventUnreadByThreadId.value, threadId)
    }
    applyThreadFlags()
  }

  function setTurnSummaryForThread(threadId: string, summary: TurnSummaryState | null): void {
    if (!threadId) return

    const previous = turnSummaryByThreadId.value[threadId]
    if (summary) {
      if (areTurnSummariesEqual(previous, summary)) return
      turnSummaryByThreadId.value = {
        ...turnSummaryByThreadId.value,
        [threadId]: summary,
      }
    } else {
      if (previous) {
        turnSummaryByThreadId.value = omitKey(turnSummaryByThreadId.value, threadId)
      }
    }
  }

  function setThreadInProgress(threadId: string, nextInProgress: boolean): void {
    if (!threadId) return
    const snapshot = taskSnapshotsByThreadId.value[threadId]
    if (nextInProgress) {
      // Keep the reducer-backed state authoritative even for optimistic
      // starts (including retry/fallback paths) that do not receive a
      // turn/started notification immediately.
      if (!snapshot || !['starting', 'running', 'waiting_approval', 'waiting_user_input', 'steering'].includes(snapshot.state)) {
        updateTaskSnapshot({ threadId, inProgress: true })
      }
    } else if (snapshot && ['starting', 'running', 'waiting_approval', 'waiting_user_input', 'steering'].includes(snapshot.state)) {
      // A start/interrupt failure can clear the legacy map without emitting a
      // terminal notification.  Reconcile the shared snapshot too or future
      // sends will continue to believe this thread is active forever.
      updateTaskSnapshot({ threadId, inProgress: false, activeTurnId: '' })
    }
    const currentValue = inProgressById.value[threadId] === true
    if (currentValue === nextInProgress) return
    if (nextInProgress) {
      inProgressById.value = {
        ...inProgressById.value,
        [threadId]: true,
      }
    } else {
      inProgressById.value = omitKey(inProgressById.value, threadId)
      clearCompletedTurnLiveState(threadId)
      clearInterruptPersistenceGate(threadId)
    }
    applyThreadFlags()
    if (!nextInProgress && threadListNextCursor) {
      scheduleRemainingThreadPages()
    }
  }

  function clearInterruptPersistenceGate(threadId: string): void {
    if (!threadId) return
    if (interruptBlockedUntilPersistedByThreadId.value[threadId]) {
      interruptBlockedUntilPersistedByThreadId.value = omitKey(interruptBlockedUntilPersistedByThreadId.value, threadId)
    }
    if (threadListedByServerById.value[threadId]) {
      threadListedByServerById.value = omitKey(threadListedByServerById.value, threadId)
    }
    if (persistedUserMessageByThreadId.value[threadId]) {
      persistedUserMessageByThreadId.value = omitKey(persistedUserMessageByThreadId.value, threadId)
    }
  }

  function blockInterruptUntilThreadIsPersisted(threadId: string): void {
    if (!threadId) return
    interruptBlockedUntilPersistedByThreadId.value = {
      ...interruptBlockedUntilPersistedByThreadId.value,
      [threadId]: true,
    }
    if (threadListedByServerById.value[threadId]) {
      threadListedByServerById.value = omitKey(threadListedByServerById.value, threadId)
    }
    if (persistedUserMessageByThreadId.value[threadId]) {
      persistedUserMessageByThreadId.value = omitKey(persistedUserMessageByThreadId.value, threadId)
    }
  }

  function maybeUnblockInterruptForPersistedThread(threadId: string): void {
    if (!threadId) return
    if (interruptBlockedUntilPersistedByThreadId.value[threadId] !== true) return
    if (threadListedByServerById.value[threadId] !== true) return
    if (persistedUserMessageByThreadId.value[threadId] !== true) return
    clearInterruptPersistenceGate(threadId)
  }

  function maybeUnblockInterruptForActiveTurn(threadId: string, turnId: string): void {
    if (!threadId || !turnId) return
    if (interruptBlockedUntilPersistedByThreadId.value[threadId] !== true) return
    clearInterruptPersistenceGate(threadId)
  }

  function markServerListedThreads(serverThreadIds: Set<string>): void {
    const pendingThreadIds = Object.keys(interruptBlockedUntilPersistedByThreadId.value)
    if (pendingThreadIds.length === 0) return

    let nextListedState = threadListedByServerById.value
    let changed = false
    for (const threadId of pendingThreadIds) {
      if (!serverThreadIds.has(threadId) || nextListedState[threadId] === true) continue
      nextListedState = {
        ...nextListedState,
        [threadId]: true,
      }
      changed = true
    }

    if (!changed) return
    threadListedByServerById.value = nextListedState
    for (const threadId of pendingThreadIds) {
      maybeUnblockInterruptForPersistedThread(threadId)
    }
  }

  function markThreadMessagesPersisted(threadId: string, messages: UiMessage[]): void {
    if (!threadId) return
    if (interruptBlockedUntilPersistedByThreadId.value[threadId] !== true) return
    if (!messages.some((message) => message.role === 'user')) return
    if (persistedUserMessageByThreadId.value[threadId] !== true) {
      persistedUserMessageByThreadId.value = {
        ...persistedUserMessageByThreadId.value,
        [threadId]: true,
      }
    }
    maybeUnblockInterruptForPersistedThread(threadId)
  }

  function markThreadUnreadByEvent(threadId: string): void {
    if (!threadId) return
    if (threadId === selectedThreadId.value) return
    if (eventUnreadByThreadId.value[threadId] === true) return
    eventUnreadByThreadId.value = {
      ...eventUnreadByThreadId.value,
      [threadId]: true,
    }
    applyThreadFlags()
  }

  function setTurnActivityForThread(threadId: string, activity: TurnActivityState | null): void {
    if (!threadId) return

    const previous = turnActivityByThreadId.value[threadId]
    if (!activity) {
      if (previous) {
        turnActivityByThreadId.value = omitKey(turnActivityByThreadId.value, threadId)
      }
      return
    }

    const normalizedLabel = sanitizeDisplayText(activity.label) || 'Thinking'
    const incomingDetails = activity.details
      .map((line) => sanitizeDisplayText(line))
      .filter((line) => line.length > 0 && line !== normalizedLabel)
    const mergedDetails = Array.from(new Set([...(previous?.details ?? []), ...incomingDetails])).slice(-3)
    const nextActivity: TurnActivityState = {
      label: normalizedLabel,
      details: mergedDetails,
    }

    if (areTurnActivitiesEqual(previous, nextActivity)) return
    turnActivityByThreadId.value = {
      ...turnActivityByThreadId.value,
      [threadId]: nextActivity,
    }
  }

  function setTurnErrorForThread(
    threadId: string,
    message: string | null,
    options: { transient?: boolean } = {},
  ): void {
    if (!threadId) return

    const previous = turnErrorByThreadId.value[threadId]
    const normalizedMessage = message ? normalizeMessageText(message) : ''
    if (!normalizedMessage) {
      if (previous) {
        turnErrorByThreadId.value = omitKey(turnErrorByThreadId.value, threadId)
      }
      return
    }

    const transient = options.transient === true
    if (previous?.message === normalizedMessage && previous.transient === transient) return

    turnErrorByThreadId.value = {
      ...turnErrorByThreadId.value,
      [threadId]: { message: normalizedMessage, transient },
    }
  }

  function clearTransientTurnErrorForThread(threadId: string): void {
    if (!threadId) return
    if (!turnErrorByThreadId.value[threadId]?.transient) return
    setTurnErrorForThread(threadId, null)
  }

  function clearAllTransientTurnErrors(): void {
    const transientThreadIds = Object.entries(turnErrorByThreadId.value)
      .filter(([, state]) => state?.transient)
      .map(([threadId]) => threadId)
    if (transientThreadIds.length === 0) return

    let nextState = turnErrorByThreadId.value
    for (const threadId of transientThreadIds) {
      nextState = omitKey(nextState, threadId)
    }
    turnErrorByThreadId.value = nextState
  }

  function currentThreadVersion(threadId: string): string {
    const thread = flattenThreads(sourceGroups.value).find((row) => row.id === threadId)
    return thread?.updatedAtIso ?? ''
  }

  function currentThreadSessionRevision(threadId: string): string {
    const thread = flattenThreads(sourceGroups.value).find((row) => row.id === threadId)
    return thread?.sessionRevision?.trim() ?? ''
  }

  function setThreadTerminalOpen(threadId: string, isOpen: boolean): void {
    if (!threadId) return
    const next = { ...terminalOpenByThreadId.value }
    if (isOpen) {
      next[threadId] = true
    } else {
      delete next[threadId]
    }
    terminalOpenByThreadId.value = next
    saveThreadTerminalOpenMap(next)
  }

  function toggleSelectedThreadTerminal(): void {
    const threadId = selectedThreadId.value
    if (!threadId) return
    setThreadTerminalOpen(threadId, !selectedThreadTerminalOpen.value)
  }

  function setPersistedMessagesForThread(threadId: string, nextMessages: UiMessage[]): void {
    const snapshot = taskSnapshotsByThreadId.value[threadId]
    if (snapshot?.terminalTurnId && snapshot.terminalTurnId !== snapshot.activeTurnId) {
      const status = snapshot.state === 'failed' ? 'failed' : snapshot.state === 'canceled' ? 'interrupted' : 'completed'
      nextMessages = settleTurnMessages(nextMessages, snapshot.terminalTurnId, status)
    }
    const previous = persistedMessagesByThreadId.value[threadId] ?? []
    if (areMessageArraysEqual(previous, nextMessages)) return
    persistedMessagesByThreadId.value = {
      ...persistedMessagesByThreadId.value,
      [threadId]: nextMessages,
    }
    // The cache is strictly a startup/read optimization. Never persist an
    // optimistic message because it has not been accepted by Codex yet.
    if (!isAndroidConversationCacheEnabled()
      || !nextMessages.some((message) => message.messageType !== 'userMessage.optimistic')) return
    const previousTimer = androidCacheWriteTimerByThreadId.get(threadId)
    if (previousTimer) clearTimeout(previousTimer)
    // Streaming assistant events can update this array dozens of times per
    // second. Coalesce them into one best-effort IndexedDB write after the
    // current burst, keeping the cache optimization from adding I/O pressure.
    const timer = setTimeout(() => {
      androidCacheWriteTimerByThreadId.delete(threadId)
      void writeAndroidConversationCache(threadId, {
        requiresHydration: androidCacheNeedsHydrationByThreadId.has(threadId),
        sessionRevision: loadedSessionRevisionByThreadId.value[threadId] ?? currentThreadSessionRevision(threadId),
        updatedAtIso: currentThreadVersion(threadId),
        hasMoreOlder: hasMoreOlderMessagesByThreadId.value[threadId] === true,
        messages: persistedMessagesByThreadId.value[threadId] ?? nextMessages,
      })
    }, 350)
    androidCacheWriteTimerByThreadId.set(threadId, timer)
  }

  function appendOptimisticUserMessage(
    threadId: string,
    text: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    fileAttachments: FileAttachment[] = [],
  ): void {
    const existing = persistedMessagesByThreadId.value[threadId] ?? []
    const nextMessage: UiMessage = {
      id: `optimistic-user:${threadId}:${Date.now()}`,
      role: 'user',
      text,
      images: imageUrls.length > 0 ? [...imageUrls] : undefined,
      skills: skills.length > 0 ? skills.map((skill) => ({ name: skill.name, path: skill.path })) : undefined,
      fileAttachments: fileAttachments.length > 0 ? fileAttachments.map((file) => ({ ...file })) : undefined,
      messageType: 'userMessage.optimistic',
    }
    setPersistedMessagesForThread(threadId, [...existing, nextMessage])
  }

  function setLiveAgentMessagesForThread(threadId: string, nextMessages: UiMessage[]): void {
    const previous = liveAgentMessagesByThreadId.value[threadId] ?? []
    if (areMessageArraysEqual(previous, nextMessages)) return
    liveAgentMessagesByThreadId.value = {
      ...liveAgentMessagesByThreadId.value,
      [threadId]: nextMessages,
    }
  }

  function clearLiveAgentMessagesForThread(threadId: string): void {
    if (!threadId) return
    if (!(threadId in liveAgentMessagesByThreadId.value)) return
    liveAgentMessagesByThreadId.value = omitKey(liveAgentMessagesByThreadId.value, threadId)
  }

  function setLiveFileChangeMessagesForThread(threadId: string, nextMessages: UiMessage[]): void {
    const previous = liveFileChangeMessagesByThreadId.value[threadId] ?? []
    if (areMessageArraysEqual(previous, nextMessages)) return
    liveFileChangeMessagesByThreadId.value = {
      ...liveFileChangeMessagesByThreadId.value,
      [threadId]: nextMessages,
    }
  }

  function setLivePlanMessagesForThread(threadId: string, nextMessages: UiMessage[]): void {
    const previous = livePlanMessagesByThreadId.value[threadId] ?? []
    if (areMessageArraysEqual(previous, nextMessages)) return
    livePlanMessagesByThreadId.value = {
      ...livePlanMessagesByThreadId.value,
      [threadId]: nextMessages,
    }
  }

  function upsertLivePlanMessage(threadId: string, nextMessage: UiMessage): void {
    const previous = livePlanMessagesByThreadId.value[threadId] ?? []
    const next = upsertMessage(previous, nextMessage)
    setLivePlanMessagesForThread(threadId, next)
  }

  function upsertLiveAgentMessage(threadId: string, nextMessage: UiMessage): void {
    const previous = liveAgentMessagesByThreadId.value[threadId] ?? []
    const next = upsertMessage(previous, nextMessage)
    setLiveAgentMessagesForThread(threadId, next)
  }

  function upsertLiveFileChangeMessage(threadId: string, nextMessage: UiMessage): void {
    const previous = liveFileChangeMessagesByThreadId.value[threadId] ?? []
    const next = upsertMessage(previous, nextMessage)
    setLiveFileChangeMessagesForThread(threadId, next)
  }

  function setLiveReasoningText(threadId: string, text: string): void {
    if (!threadId) return
    const normalized = text.trim()
    const previous = liveReasoningTextByThreadId.value[threadId] ?? ''
    if (normalized.length === 0) {
      if (!previous) return
      liveReasoningTextByThreadId.value = omitKey(liveReasoningTextByThreadId.value, threadId)
      return
    }
    if (previous === normalized) return
    liveReasoningTextByThreadId.value = {
      ...liveReasoningTextByThreadId.value,
      [threadId]: normalized,
    }
  }

  function appendLiveReasoningText(threadId: string, delta: string): void {
    if (!threadId) return
    const previous = liveReasoningTextByThreadId.value[threadId] ?? ''
    setLiveReasoningText(threadId, `${previous}${delta}`)
  }

  function clearLiveReasoningForThread(threadId: string): void {
    if (!threadId) return
    if (!(threadId in liveReasoningTextByThreadId.value)) return
    liveReasoningTextByThreadId.value = omitKey(liveReasoningTextByThreadId.value, threadId)
  }

  function clearLivePlansForThread(threadId: string): void {
    if (!threadId) return
    if (!(threadId in livePlanMessagesByThreadId.value)) return
    livePlanMessagesByThreadId.value = omitKey(livePlanMessagesByThreadId.value, threadId)
  }

  function clearLiveFileChangesForThread(threadId: string): void {
    if (!threadId) return
    if (!(threadId in liveFileChangeMessagesByThreadId.value)) return
    liveFileChangeMessagesByThreadId.value = omitKey(liveFileChangeMessagesByThreadId.value, threadId)
  }

  function clearCompletedTurnLiveState(threadId: string): void {
    if (!threadId) return
    clearLivePlansForThread(threadId)
    clearLiveReasoningForThread(threadId)
    setTurnActivityForThread(threadId, null)
    if (threadId === selectedThreadId.value) {
      activeReasoningItemId = ''
    }
    if (liveCommandsByThreadId.value[threadId]) {
      liveCommandsByThreadId.value = omitKey(liveCommandsByThreadId.value, threadId)
    }
    if (activeTurnIdByThreadId.value[threadId]) {
      activeTurnIdByThreadId.value = omitKey(activeTurnIdByThreadId.value, threadId)
    }
    // A retryable failure is idle from the session's perspective, but the
    // original request is still needed by the retry button/timer. Keep it
    // until the retry succeeds or the retry policy gives up.
    if (!turnRetryByThreadId.value[threadId]) {
      clearPendingTurnRequest(threadId)
    }
  }

  function normalizePlanStepStatus(value: unknown): UiPlanStep['status'] {
    if (value === 'completed') return 'completed'
    if (value === 'inProgress' || value === 'in_progress') return 'inProgress'
    return 'pending'
  }

  function buildPlanMessageText(plan: UiPlanData): string {
    const lines: string[] = []
    if (plan.explanation?.trim()) {
      lines.push(plan.explanation.trim())
    }
    for (const step of plan.steps) {
      const marker = step.status === 'completed' ? 'x' : step.status === 'inProgress' ? '~' : ' '
      lines.push(`- [${marker}] ${step.step}`)
    }
    return lines.join('\n').trim()
  }

  function readPlanUpdate(notification: RpcNotification): { threadId: string; message: UiMessage } | null {
    if (notification.method !== 'turn/plan/updated') return null
    const params = asRecord(notification.params)
    const threadId = extractThreadIdFromNotification(notification)
    const turnId = readString(params?.turnId) || readString(params?.turn_id)
    const rawSteps = Array.isArray(params?.plan) ? params?.plan : []
    const steps: UiPlanStep[] = rawSteps
      .map((row) => asRecord(row))
      .map((row) => ({
        step: readString(row?.step),
        status: normalizePlanStepStatus(row?.status),
      }))
      .filter((row) => row.step.length > 0)

    if (!threadId || !turnId) return null

    const explanation = readString(params?.explanation).trim()
    const plan: UiPlanData = {
      explanation: explanation || undefined,
      steps,
      isStreaming: true,
    }

    return {
      threadId,
      message: {
        id: `${turnId}:plan`,
        role: 'assistant',
        text: buildPlanMessageText(plan),
        messageType: 'plan.live',
        plan,
      },
    }
  }

  function readPlanDelta(notification: RpcNotification): { threadId: string; message: UiMessage } | null {
    if (notification.method !== 'item/plan/delta') return null
    const params = asRecord(notification.params)
    const threadId = extractThreadIdFromNotification(notification)
    const turnId = readString(params?.turnId) || readString(params?.turn_id)
    const delta = readString(params?.delta)
    if (!threadId || !turnId || !delta) return null

    const messageId = `${turnId}:plan`
    const existing = (livePlanMessagesByThreadId.value[threadId] ?? []).find((message) => message.id === messageId)
    const nextText = `${existing?.text ?? ''}${delta}`
    const nextPlan: UiPlanData | undefined = existing?.plan
      ? { ...existing.plan, isStreaming: true }
      : undefined

    return {
      threadId,
      message: {
        id: messageId,
        role: 'assistant',
        text: nextText,
        messageType: 'plan.live',
        plan: nextPlan,
      },
    }
  }

  function asRecord(value: unknown): Record<string, unknown> | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null
  }

  function readString(value: unknown): string {
    return typeof value === 'string' ? value : ''
  }

  function readNumber(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null
  }

  function getRateLimitSnapshotKey(snapshot: UiRateLimitSnapshot): string {
    return snapshot.limitId?.trim() || snapshot.limitName?.trim() || '__default__'
  }

  function normalizeRateLimitWindow(value: unknown): UiRateLimitSnapshot['primary'] {
    const record = asRecord(value)
    if (!record) return null

    const windowValue = readNumber(record.windowDurationMins)
    return {
      usedPercent: clamp(readNumber(record.usedPercent) ?? 0, 0, 100),
      windowDurationMins: windowValue,
      windowMinutes: windowValue,
      resetsAt: readNumber(record.resetsAt),
    }
  }

  function normalizeRateLimitSnapshot(value: unknown): UiRateLimitSnapshot | null {
    const record = asRecord(value)
    if (!record) return null

    const credits = asRecord(record.credits)
    return {
      limitId: readString(record.limitId) || null,
      limitName: readString(record.limitName) || null,
      primary: normalizeRateLimitWindow(record.primary),
      secondary: normalizeRateLimitWindow(record.secondary),
      credits: credits
        ? {
            hasCredits: credits.hasCredits === true,
            unlimited: credits.unlimited === true,
            balance: readString(credits.balance) || null,
          }
        : null,
      planType: readString(record.planType) || null,
    }
  }

  function normalizeRateLimitSnapshotsPayload(value: unknown): UiRateLimitSnapshot[] {
    const record = asRecord(value)
    if (!record) return []

    const next: UiRateLimitSnapshot[] = []
    const seen = new Set<string>()
    const pushSnapshot = (snapshot: UiRateLimitSnapshot | null): void => {
      if (!snapshot) return
      const key = getRateLimitSnapshotKey(snapshot)
      if (seen.has(key)) return
      seen.add(key)
      next.push(snapshot)
    }

    pushSnapshot(normalizeRateLimitSnapshot(record.rateLimits))

    const byLimitId = asRecord(record.rateLimitsByLimitId)
    if (byLimitId) {
      for (const snapshot of Object.values(byLimitId)) {
        pushSnapshot(normalizeRateLimitSnapshot(snapshot))
      }
    }

    return next
  }

  function normalizeTokenUsageBreakdown(value: unknown): UiTokenUsageBreakdown | null {
    const record = asRecord(value)
    if (!record) return null

    const totalTokens = readNumber(record.totalTokens ?? record.total_tokens)
    const inputTokens = readNumber(record.inputTokens ?? record.input_tokens)
    const cachedInputTokens = readNumber(record.cachedInputTokens ?? record.cached_input_tokens)
    const outputTokens = readNumber(record.outputTokens ?? record.output_tokens)
    const reasoningOutputTokens = readNumber(record.reasoningOutputTokens ?? record.reasoning_output_tokens)
    if (
      totalTokens === null ||
      inputTokens === null ||
      cachedInputTokens === null ||
      outputTokens === null ||
      reasoningOutputTokens === null
    ) {
      return null
    }

    return {
      totalTokens,
      inputTokens,
      cachedInputTokens,
      outputTokens,
      reasoningOutputTokens,
    }
  }

  function normalizeThreadTokenUsage(value: unknown): UiThreadTokenUsage | null {
    const record = asRecord(value)
    if (!record) return null

    const total = normalizeTokenUsageBreakdown(record.total)
    const last = normalizeTokenUsageBreakdown(record.last)
    if (!total || !last) return null

    const modelContextWindow = readNumber(record.modelContextWindow ?? record.model_context_window)
    const currentContextTokens = last.totalTokens
    const remainingContextTokens = typeof modelContextWindow === 'number'
      ? Math.max(modelContextWindow - currentContextTokens, 0)
      : null
    const remainingContextPercent = typeof modelContextWindow === 'number' && modelContextWindow > 0
      ? clamp(Math.round((remainingContextTokens ?? 0) / modelContextWindow * 100), 0, 100)
      : null

    return {
      total,
      last,
      modelContextWindow,
      currentContextTokens,
      remainingContextTokens,
      remainingContextPercent,
    }
  }

  function readThreadTokenUsageUpdate(notification: RpcNotification): { threadId: string; usage: UiThreadTokenUsage } | null {
    if (notification.method !== 'thread/tokenUsage/updated') return null
    const params = asRecord(notification.params)
    const threadId = extractThreadIdFromNotification(notification)
    const usage = normalizeThreadTokenUsage(params?.tokenUsage ?? params?.token_usage)
    if (!threadId || !usage) return null
    return { threadId, usage }
  }

  function extractThreadIdFromNotification(notification: RpcNotification): string {
    const params = asRecord(notification.params)
    if (!params) return ''

    const directThreadId = readString(params.threadId)
    if (directThreadId) return directThreadId
    const snakeThreadId = readString(params.thread_id)
    if (snakeThreadId) return snakeThreadId

    const conversationId = readString(params.conversationId)
    if (conversationId) return conversationId
    const snakeConversationId = readString(params.conversation_id)
    if (snakeConversationId) return snakeConversationId

    const thread = asRecord(params.thread)
    const nestedThreadId = readString(thread?.id)
    if (nestedThreadId) return nestedThreadId

    const turn = asRecord(params.turn)
    const turnThreadId = readString(turn?.threadId)
    if (turnThreadId) return turnThreadId
    const turnSnakeThreadId = readString(turn?.thread_id)
    if (turnSnakeThreadId) return turnSnakeThreadId

    return ''
  }

  function readTurnErrorMessage(notification: RpcNotification): string {
    if (notification.method !== 'turn/completed') return ''
    const params = asRecord(notification.params)
    const turn = asRecord(params?.turn)
    const status = readString(turn?.status) || readString(params?.status)
    const readErrorMessage = (value: unknown): string => {
      if (typeof value === 'string') return value.trim()
      const record = asRecord(value)
      if (!record) return ''
      return readString(record.message) || readErrorMessage(record.error)
    }
    const message = readErrorMessage(turn?.error)
      || readErrorMessage(params?.error)
      || readString(params?.message)
    if (status.toLowerCase() !== 'failed' && !message) return ''
    return message || 'Task failed'
  }

  function readNotificationErrorState(notification: RpcNotification): { message: string; transient: boolean } | null {
    if (notification.method !== 'error') return null
    const params = asRecord(notification.params)
    const readErrorMessage = (value: unknown): string => {
      if (typeof value === 'string') return value.trim()
      const record = asRecord(value)
      if (!record) return ''
      return readString(record.message) || readErrorMessage(record.error)
    }
    const message = readString(params?.message) || readErrorMessage(params?.error)
    if (!message) return null

    return {
      message,
      transient: params?.willRetry === true,
    }
  }

  function normalizeServerRequest(params: unknown): UiServerRequest | null {
    const row = asRecord(params)
    if (!row) return null

    const id = row.id
    const rawMethod = readString(row.method)
    const requestParams = row.params
    if (!isServerRequestId(id) || !rawMethod) {
      return null
    }

    const requestParamRecord = asRecord(requestParams)
    const method = normalizePendingServerRequestMethod(rawMethod, requestParamRecord)
    const threadId = (
      readString(requestParamRecord?.threadId) ||
      readString(requestParamRecord?.thread_id) ||
      readString(requestParamRecord?.conversationId) ||
      readString(requestParamRecord?.conversation_id) ||
      GLOBAL_SERVER_REQUEST_SCOPE
    )
    const turnId = readString(requestParamRecord?.turnId) || readString(requestParamRecord?.turn_id)
    const itemId = (
      readString(requestParamRecord?.itemId) ||
      readString(requestParamRecord?.item_id) ||
      readString(requestParamRecord?.callId) ||
      readString(requestParamRecord?.call_id)
    )
    const receivedAtIso = readString(row.receivedAtIso) || new Date().toISOString()

    return {
      id,
      method,
      threadId,
      turnId,
      itemId,
      receivedAtIso,
      ...(typeof row.requestKey === 'string' ? { requestKey: row.requestKey } : {}),
      params: requestParams ?? null,
    }
  }

  function normalizePendingServerRequestMethod(
    method: string,
    params: Record<string, unknown> | null,
  ): string {
    const normalized = method.trim()
    if (!normalized) return normalized

    if (
      normalized === 'item/commandExecution/requestApproval' ||
      normalized === 'execCommandApproval' ||
      normalized === 'exec_approval_request' ||
      looksLikeExecApprovalRequest(params)
    ) {
      return 'item/commandExecution/requestApproval'
    }

    if (
      normalized === 'item/fileChange/requestApproval' ||
      normalized === 'applyPatchApproval' ||
      normalized === 'apply_patch_approval_request' ||
      looksLikePatchApprovalRequest(params)
    ) {
      return 'item/fileChange/requestApproval'
    }

    if (
      normalized === 'item/tool/requestUserInput' ||
      normalized === 'request_user_input' ||
      looksLikeToolUserInputRequest(params)
    ) {
      return 'item/tool/requestUserInput'
    }

    if (
      normalized === 'mcpServer/elicitation/request' ||
      normalized === 'elicitation_request' ||
      looksLikeMcpServerElicitationRequest(params)
    ) {
      return 'mcpServer/elicitation/request'
    }

    if (normalized === 'item/permissions/requestApproval' || looksLikePermissionsApprovalRequest(params)) {
      return 'item/permissions/requestApproval'
    }

    if (
      normalized === 'item/tool/call' ||
      normalized === 'dynamic_tool_call_request' ||
      looksLikeToolCallRequest(params)
    ) {
      return 'item/tool/call'
    }

    return normalized
  }

  function looksLikeExecApprovalRequest(params: Record<string, unknown> | null): boolean {
    if (!params) return false
    const command = params.command
    if (Array.isArray(command) && command.some((part) => typeof part === 'string' && part.trim().length > 0)) {
      return true
    }
    if (typeof command === 'string' && command.trim().length > 0) {
      return true
    }
    return Array.isArray(params.commandActions)
  }

  function looksLikePatchApprovalRequest(params: Record<string, unknown> | null): boolean {
    if (!params) return false
    if (typeof params.grantRoot === 'string' && params.grantRoot.trim().length > 0) return true
    if (typeof params.grant_root === 'string' && params.grant_root.trim().length > 0) return true
    if (asRecord(params.fileChanges)) return true
    return asRecord(params.changes) !== null
  }

  function looksLikeToolUserInputRequest(params: Record<string, unknown> | null): boolean {
    return Boolean(params && Array.isArray(params.questions))
  }

  function looksLikeToolCallRequest(params: Record<string, unknown> | null): boolean {
    if (!params) return false
    return (
      typeof params.toolName === 'string' ||
      typeof params.tool_name === 'string' ||
      typeof params.name === 'string' ||
      Array.isArray(params.arguments)
    )
  }

  function looksLikeMcpServerElicitationRequest(params: Record<string, unknown> | null): boolean {
    if (!params) return false
    const mode = readString(params.mode)
    return (
      typeof params.serverName === 'string' &&
      typeof params.threadId === 'string' &&
      typeof params.message === 'string' &&
      (mode === 'form' || mode === 'url')
    )
  }

  function looksLikePermissionsApprovalRequest(params: Record<string, unknown> | null): boolean {
    if (!params) return false
    return (
      typeof params.threadId === 'string' &&
      typeof params.turnId === 'string' &&
      typeof params.itemId === 'string' &&
      asRecord(params.permissions) !== null
    )
  }

  function readToolRequestUserInputQuestionIds(request: UiServerRequest): string[] {
    if (request.method !== 'item/tool/requestUserInput') return []
    const params = asRecord(request.params)
    const questions = Array.isArray(params?.questions) ? params.questions : []
    const questionIds: string[] = []

    for (const row of questions) {
      const question = asRecord(row)
      const id = readString(question?.id).trim()
      if (id) {
        questionIds.push(id)
      }
    }

    return questionIds
  }

  function upsertPendingServerRequest(request: UiServerRequest): void {
    pendingServerRequestMutationVersion += 1
    const threadId = request.threadId || GLOBAL_SERVER_REQUEST_SCOPE
    const current = pendingServerRequestsByThreadId.value[threadId] ?? []
    const index = current.findIndex((row) => row.id === request.id)
    const nextRows = [...current]
    if (index >= 0) {
      nextRows.splice(index, 1, request)
    } else {
      nextRows.push(request)
    }

    pendingServerRequestsByThreadId.value = {
      ...pendingServerRequestsByThreadId.value,
      [threadId]: nextRows.sort((first, second) => first.receivedAtIso.localeCompare(second.receivedAtIso)),
    }
    if (request.threadId && isBlockingRequest(request)) {
      const activeRequest: TaskActiveRequest = {
        id: request.id,
        kind: /approval|permission/i.test(request.method)
          ? 'approval'
          : /input|requestUserInput/i.test(request.method)
            ? 'user_input'
            : 'other',
        method: request.method,
        receivedAtIso: request.receivedAtIso,
      }
      updateTaskSnapshot({ threadId: request.threadId, activeRequest })
    }
    applyThreadFlags()
  }

  function removePendingServerRequestById(requestId: ServerRequestId, requestKey?: string): void {
    const matches = (request: UiServerRequest) => request.id === requestId && (!requestKey || request.requestKey === requestKey)
    const affectedThreadIds = new Set<string>()
    let removedAny = false
    for (const [threadId, requests] of Object.entries(pendingServerRequestsByThreadId.value)) {
      if (requests.some(matches) && threadId !== GLOBAL_SERVER_REQUEST_SCOPE) {
        affectedThreadIds.add(threadId)
      }
    }
    const next: Record<string, UiServerRequest[]> = {}
    for (const [threadId, requests] of Object.entries(pendingServerRequestsByThreadId.value)) {
      const filtered = requests.filter(request => !matches(request))
      if (filtered.length !== requests.length) removedAny = true
      if (filtered.length > 0) {
        next[threadId] = filtered
      }
    }
    pendingServerRequestsByThreadId.value = next
    if (removedAny) {
      pendingServerRequestMutationVersion += 1
    }
    for (const threadId of affectedThreadIds) {
      const remaining = next[threadId] ?? []
      const request = remaining.find(isBlockingRequest)
      updateTaskSnapshot({
        threadId,
        activeRequest: request
          ? {
            id: request.id,
            kind: /approval|permission/i.test(request.method) ? 'approval' : /input|requestUserInput/i.test(request.method) ? 'user_input' : 'other',
            method: request.method,
            receivedAtIso: request.receivedAtIso,
          }
          : null,
      })
    }
    applyThreadFlags()
  }

  function clearPendingServerRequestsForThread(threadId: string, keepAsync = false): void {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return
    const hasRequests = Boolean(pendingServerRequestsByThreadId.value[normalizedThreadId])
    if (hasRequests) {
      const rows = pendingServerRequestsByThreadId.value[normalizedThreadId]
      const remaining = keepAsync ? rows.filter(row => !isBlockingRequest(row)) : []
      if (remaining.length !== rows.length) {
        pendingServerRequestMutationVersion += 1
        pendingServerRequestsByThreadId.value = remaining.length
          ? { ...pendingServerRequestsByThreadId.value, [normalizedThreadId]: remaining }
          : omitKey(pendingServerRequestsByThreadId.value, normalizedThreadId)
      }
    }
    // The bridge-local request map and reducer snapshot are separate caches.
    // Clearing only the former leaves the task stuck in waiting_approval on
    // this client after an authoritative idle/terminal read.
    const snapshot = taskSnapshotsByThreadId.value[normalizedThreadId]
    if (snapshot && (snapshot.activeRequest !== null || snapshot.state === 'waiting_approval' || snapshot.state === 'waiting_user_input')) {
      updateTaskSnapshot({ threadId: normalizedThreadId, activeRequest: null })
    }
    if (hasRequests) applyThreadFlags()
  }

  function reconcileOptionalQuestions(threadId: string, turnId: string, rows: unknown[]): void {
    const existing = pendingServerRequestsByThreadId.value[threadId] ?? []
    const optional = rows.map(normalizeServerRequest).filter((row): row is UiServerRequest =>
      !!row && row.threadId === threadId && !isBlockingRequest(row) && (!turnId || row.turnId === turnId))
    const old = existing.filter(row => !isBlockingRequest(row))
    if (old.length === optional.length && optional.every((row, i) =>
      row.id === old[i].id && row.requestKey === old[i].requestKey)) return

    pendingServerRequestMutationVersion++
    const next = [...existing.filter(isBlockingRequest), ...optional]
    pendingServerRequestsByThreadId.value = next.length
      ? { ...pendingServerRequestsByThreadId.value, [threadId]: next }
      : omitKey(pendingServerRequestsByThreadId.value, threadId)
  }

  function replacePendingServerRequests(requests: UiServerRequest[]): void {
    const previousThreadIds = Object.keys(pendingServerRequestsByThreadId.value)
      .filter((threadId) => threadId !== GLOBAL_SERVER_REQUEST_SCOPE)
    const next: Record<string, UiServerRequest[]> = {}
    for (const request of requests) {
      const threadId = request.threadId || GLOBAL_SERVER_REQUEST_SCOPE
      const current = next[threadId] ?? []
      current.push(request)
      next[threadId] = current
    }

    for (const rows of Object.values(next)) {
      rows.sort((first, second) => first.receivedAtIso.localeCompare(second.receivedAtIso))
    }

    pendingServerRequestsByThreadId.value = next
    const threadIds = new Set([
      ...previousThreadIds,
      ...Object.keys(next).filter((threadId) => threadId !== GLOBAL_SERVER_REQUEST_SCOPE),
    ])
    for (const threadId of threadIds) {
      const request = next[threadId]?.find(isBlockingRequest)
      updateTaskSnapshot({
        threadId,
        activeRequest: request
          ? {
            id: request.id,
            kind: /approval|permission/i.test(request.method) ? 'approval' : /input|requestUserInput/i.test(request.method) ? 'user_input' : 'other',
            method: request.method,
            receivedAtIso: request.receivedAtIso,
          }
          : null,
      })
    }
    // This path is used on startup/reconnect and does not pass through the
    // per-request upsert helper.  Re-apply derived sidebar flags after the
    // complete replacement so all clients observe the same pending state.
    applyThreadFlags()
  }

  function handleServerRequestNotification(notification: RpcNotification): boolean {
    if (notification.method === 'server/request') {
      const request = normalizeServerRequest(notification.params)
      if (!request) return true
      upsertPendingServerRequest(request)
      return true
    }

    if (notification.method === 'server/request/resolved' || notification.method === 'serverRequest/resolved') {
      const row = asRecord(notification.params)
      const id = row?.id ?? row?.requestId
      if (isServerRequestId(id)) {
        // Even a resolution observed before hydration invalidates a stale GET.
        pendingServerRequestMutationVersion += 1
        removePendingServerRequestById(id, readString(row?.requestKey) || undefined)
      }
      return true
    }

    return false
  }

  function sanitizeDisplayText(value: string): string {
    return value.replace(/\s+/gu, ' ').trim()
  }

  function readTurnActivity(notification: RpcNotification): { threadId: string; activity: TurnActivityState } | null {
    const threadId = extractThreadIdFromNotification(notification)
    if (!threadId) return null

    if ((notification.method === 'item/started' || notification.method === 'item/completed')
      && asRecord(asRecord(notification.params)?.item)?.type === 'sleep') {
      return { threadId, activity: { label: notification.method === 'item/started' ? 'Resting' : 'Thinking', details: [] } }
    }

    if (notification.method === 'turn/started') {
      return {
        threadId,
        activity: {
          label: 'Thinking',
          details: [],
        },
      }
    }

    if (notification.method === 'item/started') {
      const params = asRecord(notification.params)
      const item = asRecord(params?.item)
      const itemType = readString(item?.type).toLowerCase()
      if (itemType === 'reasoning') {
        return {
          threadId,
          activity: {
            label: 'Thinking',
            details: [],
          },
        }
      }
      if (itemType === 'agentmessage') {
        return {
          threadId,
          activity: {
            label: 'Writing response',
            details: [],
          },
        }
      }
      if (itemType === 'commandexecution') {
        const cmd = readString(item?.command)
        return {
          threadId,
          activity: {
            label: 'Running command',
            details: cmd ? [cmd] : [],
          },
        }
      }
      if (itemType === 'filechange') {
        const changes = Array.isArray(item?.changes) ? item.changes : []
        const firstChange = changes[0] as Record<string, unknown> | undefined
        const path = readString(firstChange?.path)
        return {
          threadId,
          activity: {
            label: 'Applying changes',
            details: path ? [path] : [],
          },
        }
      }
    }

    if (notification.method === 'item/commandExecution/outputDelta') {
      return {
        threadId,
        activity: {
          label: 'Running command',
          details: [],
        },
      }
    }

    if (notification.method === 'item/fileChange/outputDelta') {
      return {
        threadId,
        activity: {
          label: 'Applying changes',
          details: [],
        },
      }
    }

    if (
      notification.method === 'item/reasoning/summaryTextDelta' ||
      notification.method === 'item/reasoning/summaryPartAdded' ||
      notification.method === 'item/reasoning/textDelta'
    ) {
      return {
        threadId,
        activity: {
          label: 'Thinking',
          details: [],
        },
      }
    }

    if (notification.method === 'item/agentMessage/delta') {
      return {
        threadId,
        activity: {
          label: 'Writing response',
          details: [],
        },
      }
    }

    return null
  }

  function readTurnStartedInfo(notification: RpcNotification): TurnStartedInfo | null {
    if (notification.method !== 'turn/started') {
      return null
    }

    const params = asRecord(notification.params)
    if (!params) return null
    const threadId = extractThreadIdFromNotification(notification)
    if (!threadId) return null

    const turnPayload = asRecord(params.turn)
    const turnId =
      readString(turnPayload?.id) ||
      readString(params.turnId) ||
      `${threadId}:unknown`
    if (!turnId) return null

    const startedAtMs =
      taskTimestamp(turnPayload?.startedAt) ??
      taskTimestamp(params.startedAt) ??
      parseIsoTimestamp(notification.atIso) ??
      Date.now()

    return {
      threadId,
      turnId,
      startedAtMs,
    }
  }

  function readTurnCompletedInfo(notification: RpcNotification): TurnCompletedInfo | null {
    if (notification.method !== 'turn/completed') {
      return null
    }

    const params = asRecord(notification.params)
    if (!params) return null
    const threadId = extractThreadIdFromNotification(notification)
    if (!threadId) return null

    const turnPayload = asRecord(params.turn)
    const turnId =
      readString(turnPayload?.id) ||
      readString(params.turnId) ||
      `${threadId}:unknown`
    if (!turnId) return null

    const completedAtMs =
      taskTimestamp(turnPayload?.completedAt) ??
      taskTimestamp(params.completedAt) ??
      parseIsoTimestamp(notification.atIso) ??
      Date.now()

    const startedAtMs =
      taskTimestamp(turnPayload?.startedAt) ??
      taskTimestamp(params.startedAt) ??
      undefined

    return {
      threadId,
      turnId,
      completedAtMs,
      startedAtMs,
    }
  }

  function liveReasoningMessageId(reasoningItemId: string): string {
    return `${reasoningItemId}:live-reasoning`
  }

  function inferNextTurnIndex(threadId: string): number {
    const persisted = persistedMessagesByThreadId.value[threadId] ?? []
    let maxTurnIndex = -1
    for (const message of persisted) {
      if (typeof message.turnIndex === 'number' && Number.isFinite(message.turnIndex)) {
        maxTurnIndex = Math.max(maxTurnIndex, message.turnIndex)
      }
    }
    return maxTurnIndex + 1
  }

  function setTurnIndexForThread(threadId: string, turnId: string, turnIndex: number): void {
    if (!threadId || !turnId || !Number.isInteger(turnIndex) || turnIndex < 0) return
    const previous = turnIndexByTurnIdByThreadId.value[threadId] ?? {}
    if (previous[turnId] === turnIndex) return
    turnIndexByTurnIdByThreadId.value = {
      ...turnIndexByTurnIdByThreadId.value,
      [threadId]: {
        ...previous,
        [turnId]: turnIndex,
      },
    }
  }

  function replaceTurnIndexLookupForThread(threadId: string, nextLookup: Record<string, number>): void {
    const previous = turnIndexByTurnIdByThreadId.value[threadId] ?? {}
    const previousEntries = Object.entries(previous)
    const nextEntries = Object.entries(nextLookup)
    if (
      previousEntries.length === nextEntries.length
      && previousEntries.every(([turnId, turnIndex]) => nextLookup[turnId] === turnIndex)
    ) {
      return
    }

    turnIndexByTurnIdByThreadId.value = {
      ...turnIndexByTurnIdByThreadId.value,
      [threadId]: { ...nextLookup },
    }
  }

  function rebindLiveFileChangeTurnIndices(threadId: string): void {
    const current = liveFileChangeMessagesByThreadId.value[threadId]
    if (!current || current.length === 0) return

    const turnIndexByTurnId = turnIndexByTurnIdByThreadId.value[threadId] ?? {}
    let changed = false
    const next = current.map((message) => {
      if (typeof message.turnIndex === 'number' || !message.turnId) {
        return message
      }
      const turnIndex = turnIndexByTurnId[message.turnId]
      if (typeof turnIndex !== 'number') return message
      changed = true
      return { ...message, turnIndex }
    })

    if (!changed) return
    liveFileChangeMessagesByThreadId.value = {
      ...liveFileChangeMessagesByThreadId.value,
      [threadId]: next,
    }
  }

  function readReasoningStartedItemId(notification: RpcNotification): string {
    const params = asRecord(notification.params)
    if (!params) return ''

    if (notification.method === 'item/started') {
      const item = asRecord(params.item)
      if (!item || item.type !== 'reasoning') return ''
      return readString(item.id)
    }

    return ''
  }

  function readReasoningDelta(notification: RpcNotification): { messageId: string; delta: string } | null {
    const params = asRecord(notification.params)
    if (!params) return null

    // Канонический источник дельт для UI — уже нормализованный item/*.
    if (notification.method === 'item/reasoning/summaryTextDelta') {
      const itemId = readString(params.itemId)
      const delta = readString(params.delta)
      if (!itemId || !delta) return null
      return { messageId: liveReasoningMessageId(itemId), delta }
    }

    // codex also emits the full reasoning-chain stream as item/reasoning/textDelta
    // (alongside the summary stream). Without handling it, reasoning text the
    // model streams via this channel is dropped and the UI shows only the
    // summary, making long thinking phases look like a stall.
    if (notification.method === 'item/reasoning/textDelta') {
      const itemId = readString(params.itemId)
      const delta = readString(params.delta)
      if (!itemId || !delta) return null
      return { messageId: liveReasoningMessageId(itemId), delta }
    }

    return null
  }

  function readReasoningSectionBreakMessageId(notification: RpcNotification): string {
    const params = asRecord(notification.params)
    if (!params) return ''

    // Канонический source для section break — item/*
    if (notification.method === 'item/reasoning/summaryPartAdded') {
      const itemId = readString(params.itemId)
      if (!itemId) return ''
      return liveReasoningMessageId(itemId)
    }

    return ''
  }

  function readReasoningCompletedId(notification: RpcNotification): string {
    const params = asRecord(notification.params)
    if (!params) return ''

    if (notification.method === 'item/completed') {
      const item = asRecord(params.item)
      if (!item || item.type !== 'reasoning') return ''
      return liveReasoningMessageId(readString(item.id))
    }

    return ''
  }

  function readAgentMessageStarted(notification: RpcNotification): { id: string; phase?: UiMessage['messagePhase'] } | null {
    const params = asRecord(notification.params)
    if (!params) return null

    if (notification.method === 'item/started') {
      const item = asRecord(params.item)
      if (!item || item.type !== 'agentMessage') return null
      const id = readString(item.id)
      if (!id) return null
      return {
        id,
        ...(item.phase === 'commentary' || item.phase === 'final_answer' ? { phase: item.phase } : {}),
      }
    }

    return null
  }

  function readAgentMessageDelta(notification: RpcNotification): { messageId: string; delta: string } | null {
    const params = asRecord(notification.params)
    if (!params) return null

    // Канонический live-канал агентского текста.
    if (notification.method === 'item/agentMessage/delta') {
      const messageId = readString(params.itemId)
      const delta = readString(params.delta)
      if (!messageId || !delta) return null
      return { messageId, delta }
    }

    return null
  }

  function readAgentMessageCompleted(notification: RpcNotification): UiMessage | null {
    const params = asRecord(notification.params)
    if (!params) return null

    if (notification.method === 'item/completed') {
      const item = asRecord(params.item)
      if (!item || item.type !== 'agentMessage') return null
      const id = readString(item.id)
      const text = readString(item.text)
      const questions = readAsyncQuestions(item)
      if (!id || (!text && !questions)) return null
      return {
        id,
        role: 'assistant',
        text,
        ...(questions ? { questions } : {}),
        messageType: 'agentMessage.live',
        ...(item.phase === 'commentary' || item.phase === 'final_answer' ? { messagePhase: item.phase } : {}),
        turnId: readString(params.turnId) || undefined,
        turnStatus: 'inProgress',
      }
    }

    return null
  }

  function toLocalImageUrl(path: string): string {
    return `/codex-local-image?path=${encodeURIComponent(path)}`
  }

  function toImageGenerationUrl(value: string): string {
    const trimmed = value.trim()
    if (!trimmed) return ''
    if (
      trimmed.startsWith('data:') ||
      trimmed.startsWith('http://') ||
      trimmed.startsWith('https://') ||
      trimmed.startsWith('/codex-local-image?')
    ) {
      return trimmed
    }
    const compact = trimmed.replace(/\s+/gu, '')
    if (!/^[A-Za-z0-9+/]+={0,2}$/u.test(compact)) return ''
    return `data:image/png;base64,${compact}`
  }

  function readCompletedImageView(notification: RpcNotification): UiMessage | null {
    if (notification.method !== 'item/completed') return null
    const params = asRecord(notification.params)
    const item = asRecord(params?.item)
    if (!item) return null
    const id = readString(item.id)
    if (!id) return null
    if (item.type === 'imageView') {
      const path = readString(item.path)
      if (!path) return null
      return {
        id,
        role: 'assistant',
        text: '',
        images: [toLocalImageUrl(path)],
        messageType: 'imageView',
      }
    }
    if (item.type !== 'imageGeneration' && item.type !== 'image_generation') return null
    const result = readString(item.result)
    const imageUrl = result ? toImageGenerationUrl(result) : ''
    if (!imageUrl) return null
    return {
      id,
      role: 'assistant',
      text: '',
      images: [imageUrl],
      messageType: 'imageView',

    }
  }

  function readCommandExecutionStarted(notification: RpcNotification): UiMessage | null {
    if (notification.method !== 'item/started') return null
    const params = asRecord(notification.params)
    const item = asRecord(params?.item)
    if (!item || item.type !== 'commandExecution') return null
    const id = readString(item.id)
    const command = readString(item.command)
    if (!id) return null
    const cwd = typeof item.cwd === 'string' ? item.cwd : null
    const threadId = extractThreadIdFromNotification(notification)
    const turnId = readString(params?.turnId) || readString(params?.turn_id)
    const turnIndex = threadId && turnId
      ? turnIndexByTurnIdByThreadId.value[threadId]?.[turnId]
      : undefined
    return {
      id,
      role: 'system',
      text: command,
      messageType: 'commandExecution',
      commandExecution: { command, cwd, status: 'inProgress', aggregatedOutput: '', exitCode: null },
      turnId: turnId || undefined,
      turnIndex: typeof turnIndex === 'number' ? turnIndex : undefined,
    }
  }

  function readCommandOutputDelta(notification: RpcNotification): { itemId: string; delta: string } | null {
    if (notification.method !== 'item/commandExecution/outputDelta') return null
    const params = asRecord(notification.params)
    if (!params) return null
    const itemId = readString(params.itemId)
    const delta = readString(params.delta)
    if (!itemId || !delta) return null
    return { itemId, delta }
  }

  function readCommandExecutionCompleted(notification: RpcNotification): UiMessage | null {
    if (notification.method !== 'item/completed') return null
    const params = asRecord(notification.params)
    const item = asRecord(params?.item)
    if (!item || item.type !== 'commandExecution') return null
    const id = readString(item.id)
    const command = readString(item.command)
    if (!id) return null
    const cwd = typeof item.cwd === 'string' ? item.cwd : null
    const statusRaw = readString(item.status)
    const status: CommandExecutionData['status'] =
      statusRaw === 'failed' ? 'failed' : statusRaw === 'declined' ? 'declined' : statusRaw === 'interrupted' ? 'interrupted' : 'completed'
    const aggregatedOutput = typeof item.aggregatedOutput === 'string' ? item.aggregatedOutput : ''
    const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null
    const threadId = extractThreadIdFromNotification(notification)
    const turnId = readString(params?.turnId) || readString(params?.turn_id)
    const turnIndex = threadId && turnId
      ? turnIndexByTurnIdByThreadId.value[threadId]?.[turnId]
      : undefined
    return {
      id,
      role: 'system',
      text: command,
      messageType: 'commandExecution',
      commandExecution: { command, cwd, status, aggregatedOutput, exitCode },
      turnId: turnId || undefined,
      turnIndex: typeof turnIndex === 'number' ? turnIndex : undefined,
    }
  }

  function readCompletedFileChange(notification: RpcNotification): UiMessage | null {
    if (notification.method !== 'item/completed') return null
    const params = asRecord(notification.params)
    const item = asRecord(params?.item)
    if (!item || item.type !== 'fileChange') return null
    const id = readString(item.id)
    if (!id) return null
    const threadId = readString(params?.threadId)
    const turnId = readString(params?.turnId)
    const turnIndex = threadId && turnId
      ? turnIndexByTurnIdByThreadId.value[threadId]?.[turnId]
      : undefined

    const fileChanges = toUiFileChanges(item.changes)
    const fileChangeStatus = normalizeFileChangeStatus(item.status)
    if (fileChanges.length === 0 || fileChangeStatus !== 'completed') return null

    return {
      id,
      role: 'system',
      text: '',
      messageType: 'fileChange',
      fileChangeStatus,
      fileChanges,
      turnId: turnId || undefined,
      turnIndex: typeof turnIndex === 'number' ? turnIndex : undefined,
    }
  }

  function upsertLiveCommand(threadId: string, msg: UiMessage): void {
    const previous = liveCommandsByThreadId.value[threadId] ?? []
    const next = upsertMessage(previous, msg)
    if (next === previous) return
    liveCommandsByThreadId.value = { ...liveCommandsByThreadId.value, [threadId]: next }
  }

  function removeLiveCommandsPersistedIn(threadId: string, persistedMessages: UiMessage[]): void {
    const current = liveCommandsByThreadId.value[threadId]
    if (!current || current.length === 0) return
    const persistedIds = new Set(persistedMessages.map((m) => m.id))
    const next = current.filter((m) => !persistedIds.has(m.id))
    if (next.length === current.length) return
    if (next.length === 0) {
      liveCommandsByThreadId.value = omitKey(liveCommandsByThreadId.value, threadId)
    } else {
      liveCommandsByThreadId.value = { ...liveCommandsByThreadId.value, [threadId]: next }
    }
  }

  function removeLiveFileChangesPersistedIn(threadId: string, persistedMessages: UiMessage[]): void {
    const current = liveFileChangeMessagesByThreadId.value[threadId]
    if (!current || current.length === 0) return
    const persistedIds = new Set(persistedMessages.map((message) => message.id))
    const persistedTurnIds = new Set(
      persistedMessages
        .filter((message) => message.messageType === 'fileChange' && typeof message.turnId === 'string' && message.turnId.length > 0)
        .map((message) => message.turnId as string),
    )
    const persistedTurnIndices = new Set(
      persistedMessages
        .filter((message) => message.messageType === 'fileChange' && typeof message.turnIndex === 'number')
        .map((message) => message.turnIndex as number),
    )
    const next = current.filter((message) => (
      !persistedIds.has(message.id)
      && !(message.turnId && persistedTurnIds.has(message.turnId))
      && !(typeof message.turnIndex === 'number' && persistedTurnIndices.has(message.turnIndex))
    ))
    if (next.length === current.length) return
    if (next.length === 0) {
      liveFileChangeMessagesByThreadId.value = omitKey(liveFileChangeMessagesByThreadId.value, threadId)
    } else {
      liveFileChangeMessagesByThreadId.value = { ...liveFileChangeMessagesByThreadId.value, [threadId]: next }
    }
  }

  function isAgentContentEvent(notification: RpcNotification): boolean {
    if (notification.method === 'item/agentMessage/delta') {
      return true
    }

    const params = asRecord(notification.params)
    if (!params) return false

    if (notification.method === 'item/completed') {
      const item = asRecord(params.item)
      return item?.type === 'agentMessage'
    }

    return false
  }

  function extractTurnIdFromNotification(notification: RpcNotification): string {
    const params = asRecord(notification.params)
    if (!params) return ''
    const turn = asRecord(params.turn)
    const item = asRecord(params.item)
    return readString(turn?.id)
      || readString(params.turnId)
      || readString(params.turn_id)
      || readString(item?.turnId)
      || readString(item?.turn_id)
  }

  function isTurnScopedNotification(method: string): boolean {
    return method === 'turn/completed'
      || method === 'turn/interrupt'
      || method === 'error'
      || method === 'server/request'
      || method.startsWith('item/')
  }

  function applyRealtimeUpdates(notification: RpcNotification): void {
    if (handleThreadGoalNotification(notification)) {
      return
    }

    const taskThreadId = extractThreadIdFromNotification(notification)
    const incomingTurnId = extractTurnIdFromNotification(notification)
    const currentTurnId = taskThreadId
      ? activeTurnIdByThreadId.value[taskThreadId]
        || taskSnapshotsByThreadId.value[taskThreadId]?.activeTurnId
        || ''
      : ''
    const terminalTurnId = taskThreadId ? taskSnapshotsByThreadId.value[taskThreadId]?.terminalTurnId ?? '' : ''
    const isStaleTurnNotification = Boolean(
      taskThreadId
      && incomingTurnId
      && ((currentTurnId && incomingTurnId !== currentTurnId)
        || (terminalTurnId && incomingTurnId === terminalTurnId && incomingTurnId !== currentTurnId))
      && isTurnScopedNotification(notification.method)
      && notification.method !== 'turn/started',
    )
    // Do not feed stale frames into either the reducer or imperative live
    // maps.  The subscription-level cursor has already consumed the frame;
    // passing it to the reducer would let activity notifications replace the
    // current active turn before the guard returns. After completion, delayed
    // item frames must also stay out of the imperative maps or they would
    // recreate an inProgress message for an already-terminal turn.
    if (isStaleTurnNotification) {
      return
    }

    if (taskThreadId) {
      updateTaskSnapshot({
        threadId: taskThreadId,
        notification,
        atIso: notification.atIso,
      })
    }
    if (
      taskThreadId
      && (notification.method === 'queue/enqueued' || notification.method === 'queue/updated')
    ) {
      // Queue notifications may be emitted by another browser (or by the
      // backend worker) while a queue GET is in flight.  Invalidate that
      // read's generation before scheduling reconciliation so its response
      // cannot roll the queue back to an older snapshot.
      nextQueueMutationVersion(taskThreadId)
      // Queue notifications carry only a depth and message id.  Refresh the
      // full queue for the affected thread so every browser's queue list (not
      // just its aggregate badge) converges after another client mutates it.
      scheduleQueueStateRefresh(taskThreadId)
    }
    if (handleServerRequestNotification(notification)) {
      return
    }

    if (notification.method === 'account/rateLimits/updated') {
      scheduleRateLimitRefresh()
    }

    if (notification.method === 'thread/settings/updated') {
      const params = asRecord(notification.params)
      const id = readString(params?.threadId)
      const settings = asRecord(params?.threadSettings)
      if (!id || !settings || pendingSettings.has(id)) return
      settingsRevision.set(id, (settingsRevision.get(id) ?? 0) + 1)
      receiveSettings(id, {
        model: readString(settings.model), modelProvider: readString(settings.modelProvider),
        reasoningEffort: settings.effort,
        serviceTier: settings.serviceTier === null ? null : readString(settings.serviceTier) || undefined,
      })
      return
    }

    if (notification.method === 'thread/name/updated') {
      const params = asRecord(notification.params)
      const threadId = readString(params?.threadId)
      const threadName = readString(params?.threadName)
      if (threadId && threadName) {
        threadTitleById.value = { ...threadTitleById.value, [threadId]: threadName }
        applyThreadFlags()
        void persistThreadTitle(threadId, threadName)
      }
    }

    if (notification.method === 'account/rateLimits/updated') {
      setCodexRateLimit(pickCodexRateLimitSnapshot(notification.params))
      return
    }

    const tokenUsageUpdate = readThreadTokenUsageUpdate(notification)
    if (tokenUsageUpdate) {
      setThreadTokenUsage(tokenUsageUpdate.threadId, tokenUsageUpdate.usage)
      return
    }

    const turnActivity = readTurnActivity(notification)
    if (turnActivity) {
      setTurnActivityForThread(turnActivity.threadId, turnActivity.activity)
    }

    const notificationThreadId = extractThreadIdFromNotification(notification)
    const notificationErrorState = readNotificationErrorState(notification)
    if (!notificationErrorState && notificationThreadId) {
      clearTransientTurnErrorForThread(notificationThreadId)
    }

    const startedTurn = readTurnStartedInfo(notification)
    if (startedTurn) {
      clearTurnRetry(startedTurn.threadId)
      pendingTurnStartsById.set(startedTurn.turnId, startedTurn)
      setTurnIndexForThread(startedTurn.threadId, startedTurn.turnId, inferNextTurnIndex(startedTurn.threadId))
      activeTurnIdByThreadId.value = {
        ...activeTurnIdByThreadId.value,
        [startedTurn.threadId]: startedTurn.turnId,
      }
      maybeUnblockInterruptForActiveTurn(startedTurn.threadId, startedTurn.turnId)
      clearLivePlansForThread(startedTurn.threadId)
      clearLiveFileChangesForThread(startedTurn.threadId)
      setTurnSummaryForThread(startedTurn.threadId, null)
      setTurnErrorForThread(startedTurn.threadId, null)
      setThreadInProgress(startedTurn.threadId, true)
      scheduleQueueStateRefresh(startedTurn.threadId)
      if (eventUnreadByThreadId.value[startedTurn.threadId]) {
        eventUnreadByThreadId.value = omitKey(eventUnreadByThreadId.value, startedTurn.threadId)
      }
    }

    const completedTurn = readTurnCompletedInfo(notification)
    const turnErrorMessage = readTurnErrorMessage(notification)
    if (completedTurn) {
      const pendingTurnRequest = pendingTurnRequestByThreadId.value[completedTurn.threadId]
      const startedTurnState = pendingTurnStartsById.get(completedTurn.turnId)
      if (startedTurnState) {
        pendingTurnStartsById.delete(completedTurn.turnId)
      }

      const rawDurationMs =
        readNumber(asRecord(notification.params)?.durationMs) ??
        readNumber(asRecord(asRecord(notification.params)?.turn)?.durationMs) ??
        (typeof completedTurn.startedAtMs === 'number'
          ? completedTurn.completedAtMs - completedTurn.startedAtMs
          : null) ??
        (startedTurnState ? completedTurn.completedAtMs - startedTurnState.startedAtMs : null)

      const durationMs = typeof rawDurationMs === 'number' ? Math.max(0, rawDurationMs) : 0
      setTurnSummaryForThread(completedTurn.threadId, {
        turnId: completedTurn.turnId,
        durationMs,
      })
      if (activeTurnIdByThreadId.value[completedTurn.threadId]) {
        activeTurnIdByThreadId.value = omitKey(activeTurnIdByThreadId.value, completedTurn.threadId)
      }
      setThreadInProgress(completedTurn.threadId, false)
      setTurnActivityForThread(completedTurn.threadId, null)
      markThreadUnreadByEvent(completedTurn.threadId)
      if (!isRetryableTurnError(turnErrorMessage)) {
        clearPendingTurnRequest(completedTurn.threadId)
        scheduleQueueStateRefresh(completedTurn.threadId)
      }
    }

    if (turnErrorMessage) {
      const failedThreadId = completedTurn?.threadId || extractThreadIdFromNotification(notification)
      if (failedThreadId) {
        setTurnErrorForThread(failedThreadId, turnErrorMessage)
      }
      error.value = turnErrorMessage
      if (failedThreadId && isRetryableTurnError(turnErrorMessage)) {
        scheduleTurnRetry(failedThreadId, turnErrorMessage, completedTurn?.turnId ?? '')
      }
    } else if (completedTurn) {
      setTurnErrorForThread(completedTurn.threadId, null)
    }

    if (notificationErrorState) {
      const errorThreadId = notificationThreadId
      if (errorThreadId) {
        setTurnErrorForThread(errorThreadId, notificationErrorState.message, {
          transient: notificationErrorState.transient,
        })
      }
      error.value = notificationErrorState.message
      if (errorThreadId && notificationErrorState.transient !== true && isRetryableTurnError(notificationErrorState.message)) {
        scheduleTurnRetry(errorThreadId, notificationErrorState.message)
      }
    }

    const planUpdate = readPlanUpdate(notification)
    if (planUpdate) {
      upsertLivePlanMessage(planUpdate.threadId, planUpdate.message)
      setTurnActivityForThread(planUpdate.threadId, {
        label: 'Planning',
        details: planUpdate.message.plan?.steps.map((step) => step.step).slice(0, 2) ?? [],
      })
    }

    const planDelta = readPlanDelta(notification)
    if (planDelta) {
      upsertLivePlanMessage(planDelta.threadId, planDelta.message)
      setTurnActivityForThread(planDelta.threadId, {
        label: 'Planning',
        details: [],
      })
    }

    if (!notificationThreadId || notificationThreadId !== selectedThreadId.value) return

    const startedAgentMessage = readAgentMessageStarted(notification)
    if (startedAgentMessage) {
      activeReasoningItemId = ''
      if (startedAgentMessage.phase) {
        liveAgentMessagePhaseById.set(startedAgentMessage.id, startedAgentMessage.phase)
      }
    }

    const liveAgentMessageDelta = readAgentMessageDelta(notification)
    if (liveAgentMessageDelta) {
      const existing = (liveAgentMessagesByThreadId.value[notificationThreadId] ?? [])
        .find((message) => message.id === liveAgentMessageDelta.messageId)
      const nextText = `${existing?.text ?? ''}${liveAgentMessageDelta.delta}`
      upsertLiveAgentMessage(notificationThreadId, {
        id: liveAgentMessageDelta.messageId,
        role: 'assistant',
        text: nextText,
        messageType: 'agentMessage.live',
        messagePhase: existing?.messagePhase ?? liveAgentMessagePhaseById.get(liveAgentMessageDelta.messageId),
        turnId: existing?.turnId ?? (readString(asRecord(notification.params)?.turnId) || undefined),
        turnStatus: 'inProgress',
      })
    }

    const completedAgentMessage = readAgentMessageCompleted(notification)
    if (completedAgentMessage) {
      upsertLiveAgentMessage(notificationThreadId, {
        ...completedAgentMessage,
        messagePhase: completedAgentMessage.messagePhase ?? liveAgentMessagePhaseById.get(completedAgentMessage.id),
      })
      liveAgentMessagePhaseById.delete(completedAgentMessage.id)
    }

    const completedImageView = readCompletedImageView(notification)
    if (completedImageView) {
      upsertLiveAgentMessage(notificationThreadId, completedImageView)

    }

    const startedReasoningItemId = readReasoningStartedItemId(notification)
    if (startedReasoningItemId) {
      activeReasoningItemId = startedReasoningItemId
    }

    const liveReasoningDelta = readReasoningDelta(notification)
    if (liveReasoningDelta) {
      appendLiveReasoningText(notificationThreadId, liveReasoningDelta.delta)
    }

    const sectionBreakMessageId = readReasoningSectionBreakMessageId(notification)
    if (sectionBreakMessageId) {
      const current = liveReasoningTextByThreadId.value[notificationThreadId] ?? ''
      if (current.trim().length > 0 && !current.endsWith('\n\n')) {
        setLiveReasoningText(notificationThreadId, `${current}\n\n`)
      }
    }

    const completedReasoningMessageId = readReasoningCompletedId(notification)
    if (completedReasoningMessageId) {
      if (completedReasoningMessageId === liveReasoningMessageId(activeReasoningItemId)) {
        activeReasoningItemId = ''
      }
    }

    const commandStarted = readCommandExecutionStarted(notification)
    if (commandStarted) {
      upsertLiveCommand(notificationThreadId, commandStarted)
      setTurnActivityForThread(notificationThreadId, { label: 'Running command', details: [commandStarted.commandExecution?.command ?? ''] })
    }

    const commandDelta = readCommandOutputDelta(notification)
    if (commandDelta) {
      const current = (liveCommandsByThreadId.value[notificationThreadId] ?? []).find((m) => m.id === commandDelta.itemId)
      if (current?.commandExecution) {
        upsertLiveCommand(notificationThreadId, {
          ...current,
          commandExecution: { ...current.commandExecution, aggregatedOutput: `${current.commandExecution.aggregatedOutput}${commandDelta.delta}` },
        })
      }
    }

    const commandCompleted = readCommandExecutionCompleted(notification)
    if (commandCompleted) {
      upsertLiveCommand(notificationThreadId, commandCompleted)
    }

    const completedFileChange = readCompletedFileChange(notification)
    if (completedFileChange) {
      upsertLiveFileChangeMessage(notificationThreadId, completedFileChange)
    }

    if (isAgentContentEvent(notification)) {
      activeReasoningItemId = ''
      clearLiveReasoningForThread(notificationThreadId)
    }

    if (notification.method === 'turn/completed') {
      activeReasoningItemId = ''
      shouldAutoScrollOnNextAgentEvent = false
      clearLiveReasoningForThread(notificationThreadId)
      if (liveCommandsByThreadId.value[notificationThreadId]) {
        liveCommandsByThreadId.value = omitKey(liveCommandsByThreadId.value, notificationThreadId)
      }
      const completedThreadId = extractThreadIdFromNotification(notification)
      if (completedThreadId) {
        clearDelayedTurnSync(completedThreadId)
        setThreadInProgress(completedThreadId, false)
        setTurnActivityForThread(completedThreadId, null)
        markThreadUnreadByEvent(completedThreadId)
        if (!isRetryableTurnError(turnErrorMessage)) {
          clearPendingTurnRequest(completedThreadId)
          scheduleQueueStateRefresh(completedThreadId)
        }
      }
    }

  }

  function queueEventDrivenSync(notification: RpcNotification): void {
    if (
      notification.method === 'thread/tokenUsage/updated'
      || notification.method === 'thread/settings/updated'
      || notification.method === 'thread/goal/updated'
      || notification.method === 'thread/goal/cleared'
    ) return

    const method = notification.method
    const shouldRefreshAfterRequestResolution = method === 'server/request/resolved'
    const shouldRefreshMessages =
      method === 'turn/started' ||
      method === 'turn/completed' ||
      method === 'error' ||
      shouldRefreshAfterRequestResolution
    const shouldRefreshThreads =
      method.startsWith('thread/') ||
      method === 'turn/completed' ||
      shouldRefreshAfterRequestResolution

    if (!shouldRefreshMessages && !shouldRefreshThreads) return

    const threadId = extractThreadIdFromNotification(notification)
    if (threadId && shouldRefreshMessages) {
      pendingThreadMessageRefresh.add(threadId)
    }

    if (shouldRefreshThreads) {
      pendingThreadsRefresh = true
      pendingThreadsRefreshForce = true
    }

    if (eventSyncTimer !== null || typeof window === 'undefined') return
    eventSyncTimer = window.setTimeout(() => {
      eventSyncTimer = null
      void syncFromNotifications()
    }, EVENT_SYNC_DEBOUNCE_MS)
  }

  async function hydrateWorkspaceRootsStateIfNeeded(
    groups: UiProjectGroup[],
    rootsState: WorkspaceRootsState | null,
  ): Promise<void> {
    if (hasHydratedWorkspaceRootsState) return
    hasHydratedWorkspaceRootsState = true

    try {
      if (!rootsState) return
      const hydratedOrder: string[] = []
      for (const rootPath of getWorkspaceProjectOrderPaths(rootsState)) {
        const projectName = toProjectNameFromWorkspaceRoot(rootPath)
        if (hydratedOrder.includes(projectName)) continue
        hydratedOrder.push(projectName)
      }

      if (hydratedOrder.length > 0) {
        const mergedOrder = rootsState.projectOrder.length > 0
          ? mergeProjectOrder(hydratedOrder, groups)
          : mergeProjectOrder(projectOrder.value, groups)
        if (!areStringArraysEqual(projectOrder.value, mergedOrder)) {
          projectOrder.value = mergedOrder
        }
      }

      if (Object.keys(rootsState.labels).length > 0 || (rootsState.remoteProjects ?? []).length > 0) {
        const nextLabels = { ...projectDisplayNameById.value }
        let changed = false
        for (const [rootPath, label] of Object.entries(rootsState.labels)) {
          const normalizedRootPath = normalizePathForUi(rootPath).trim()
          const projectNames = [toProjectNameFromWorkspaceRoot(rootPath)]
          if (normalizedRootPath) projectNames.push(normalizedRootPath)
          for (const projectName of projectNames) {
            if (nextLabels[projectName] === label) continue
            nextLabels[projectName] = label
            changed = true
          }
        }
        for (const rootPath of rootsState.order) {
          const leafName = toProjectNameFromWorkspaceRoot(rootPath)
          const parentLeafName = toProjectName(getPathParent(rootPath))
          if (!parentLeafName.startsWith('.') || parentLeafName === leafName) continue
          const displayName = `${leafName} ${parentLeafName}`
          if (nextLabels[leafName] !== undefined || nextLabels[leafName] === displayName) continue
          nextLabels[leafName] = displayName
          changed = true
        }
        for (const remoteProject of rootsState.remoteProjects ?? []) {
          const label = getRemoteProjectDisplayName(remoteProject)
          if (nextLabels[remoteProject.id] === label) continue
          nextLabels[remoteProject.id] = label
          changed = true
        }
        if (changed) {
          projectDisplayNameById.value = nextLabels
        }
      }
    } catch {
      // Keep local storage fallback when global state is unavailable.
    }
  }

  async function loadThreadTitleCacheIfNeeded(options: { force?: boolean } = {}): Promise<void> {
    if (options.force !== true && Object.keys(threadTitleById.value).length > 0) return
    try {
      const cache = await getThreadTitleCache()
      if (Object.keys(cache.titles).length > 0) {
        threadTitleById.value = cache.titles
      }
    } catch {
      // Title cache is optional; keep UI functional.
    }
  }

  async function loadWorkspaceRootsStateForThreadList(): Promise<WorkspaceRootsState | null> {
    try {
      return await getWorkspaceRootsState()
    } catch {
      return null
    }
  }

  async function requestThreadTitleGeneration(threadId: string, prompt: string, cwd: string | null): Promise<void> {
    if (threadTitleById.value[threadId]) return
    const trimmed = prompt.trim()
    if (!trimmed) return
    const truncated = trimmed.length > 300 ? trimmed.slice(0, 300) : trimmed
    try {
      const title = await generateThreadTitle(truncated, cwd) || toOptimisticThreadTitle(trimmed)
      if (threadTitleById.value[threadId]) return
      threadTitleById.value = { ...threadTitleById.value, [threadId]: title }
      applyThreadFlags()
      void persistThreadTitle(threadId, title)
      try {
        await renameThread(threadId, title)
      } catch {
        // Keep the web title usable if the official name update is unavailable.
      }
    } catch {
      // Title generation is best-effort.
    }
  }

  function filterGroupsByWorkspaceRoots(
    groups: UiProjectGroup[],
    rootsState: WorkspaceRootsState | null,
  ): UiProjectGroup[] {
    const duplicateLeafNames = collectDuplicateProjectLeafNames(groups, rootsState)
    const disambiguatedGroups = disambiguateProjectGroupsByCwd(groups, rootsState)
    const groupsWithWorkspaceRoots = addWorkspaceRootPlaceholderGroups(disambiguatedGroups, rootsState, duplicateLeafNames)
    if (!rootsState || (rootsState.order.length === 0 && (rootsState.remoteProjects ?? []).length === 0)) return groupsWithWorkspaceRoots
    const allowedProjectNames = new Set<string>()
    for (const projectName of getWorkspaceProjectOrderNames(rootsState, duplicateLeafNames)) {
      allowedProjectNames.add(projectName)
    }
    const filteredGroups = groupsWithWorkspaceRoots.filter((group) => {
      if (allowedProjectNames.has(group.projectName)) return true
      return isProjectlessGroup(group)
    })
    return orderGroupsByWorkspaceProjectOrder(filteredGroups, rootsState, duplicateLeafNames)
  }

  function applyThreadGroups(groups: UiProjectGroup[], rootsState: WorkspaceRootsState | null): void {
    const visibleGroups = filterGroupsByWorkspaceRoots(groups, rootsState)
    const hasWorkspaceRootsState = Boolean(
      rootsState && (rootsState.order.length > 0 || rootsState.projectOrder.length > 0 || (rootsState.remoteProjects ?? []).length > 0),
    )

    const nextProjectOrder = rootsState?.projectOrder.length
      ? mergeProjectOrder(
        getWorkspaceProjectOrderNames(rootsState, collectDuplicateProjectLeafNames(groups, rootsState)),
        visibleGroups,
      )
      : mergeProjectOrder(projectOrder.value, visibleGroups)
    if (!areStringArraysEqual(projectOrder.value, nextProjectOrder)) {
      projectOrder.value = nextProjectOrder
      if (!hasWorkspaceRootsState) {
        saveProjectOrder(projectOrder.value)
      }
    }

    const orderedGroups = orderGroupsByProjectOrder(visibleGroups, projectOrder.value)
    markServerListedThreads(new Set(flattenThreads(orderedGroups).map((thread) => thread.id)))
    reconcileIncomingSessionActivity(flattenThreads(orderedGroups))
    const mergedWithInProgress = mergeIncomingWithLocalInProgressThreads(
      sourceGroups.value,
      orderedGroups,
      inProgressById.value,
    )
    sourceGroups.value = mergeThreadGroups(sourceGroups.value, mergedWithInProgress)
    inProgressById.value = pruneThreadStateMap(
      inProgressById.value,
      new Set(flattenThreads(sourceGroups.value).map((thread) => thread.id)),
    )
    applyThreadFlags()
  }

  /**
   * Promote activity observed by the bridge into the local status map.  The
   * map historically only received websocket notifications, which meant a
   * desktop-owned session could be marked active in the fresh thread list but
   * immediately overwritten to idle by `applyThreadFlags`.
   *
   * Idle markers are recorded for transition detection, while the local
   * active bit is cleared by `loadMessages` after it consumes the authoritative
   * snapshot.  This keeps live-overlay cleanup in one transition path.
   */
  function reconcileIncomingSessionActivity(threads: UiThread[]): void {
    let nextInProgress = inProgressById.value
    let changed = false
    const idleThreadIdsToClear = new Set<string>()

    for (const thread of threads) {
      const threadId = thread.id.trim()
      if (!threadId) continue

      // Older bridges may expose only the normalized `inProgress` bit.  A
      // positive value is still safe to promote; idle values require the
      // explicit activity marker below before they can clear local state.
      if (thread.sessionActivityKnown !== true && thread.inProgress === true) {
        // Keep the reducer-backed snapshot in sync as well as the legacy
        // sidebar map.  Otherwise a previously completed row can suppress a
        // fresh active marker from an older bridge build.
        updateTaskSnapshot({ threadId, inProgress: true })
        if (nextInProgress[threadId] !== true) {
          nextInProgress = { ...nextInProgress, [threadId]: true }
          changed = true
        }
        continue
      }
      if (thread.sessionActivityKnown !== true) continue

      const revision = thread.sessionRevision?.trim() ?? ''
      const incoming: ThreadStatusSnapshot = {
        inProgress: thread.inProgress === true,
        revision,
        terminalState: thread.taskState === 'failed' || thread.taskState === 'canceled' || thread.taskState === 'completed'
          ? thread.taskState
          : '',
        terminalTurnId: thread.terminalTurnId,
        terminalError: thread.taskError,
      }
      sessionActivityByThreadId.set(threadId, incoming)

      // The session activity marker is authoritative for the task lifecycle,
      // including threads that are not currently selected.  Updating the
      // snapshot here lets the sidebar converge without opening every thread
      // and without waiting for a selected-thread message hydration.
      updateTaskSnapshot({
        threadId,
        inProgress: incoming.inProgress,
        activeRequest: incoming.inProgress ? undefined : null,
        terminalTurnId: incoming.terminalTurnId,
        terminalState: incoming.terminalState,
        terminalError: incoming.terminalError,
        revision,
      })

      if (incoming.inProgress) {
        if (nextInProgress[threadId] === true) continue
        nextInProgress = { ...nextInProgress, [threadId]: true }
        changed = true
        continue
      }

      // The selected thread still gets an authoritative message hydration in
      // syncThreadStatus, which also reconciles its live overlay.  For every
      // other thread there is no hydration pass, so clear the legacy active
      // bit now or its sidebar spinner would remain stuck forever.
      if (threadId !== selectedThreadId.value && nextInProgress[threadId] === true) {
        idleThreadIdsToClear.add(threadId)
      }
    }

    for (const threadId of idleThreadIdsToClear) {
      nextInProgress = omitKey(nextInProgress, threadId)
      clearCompletedTurnLiveState(threadId)
      clearInterruptPersistenceGate(threadId)
      changed = true
    }

    if (changed) {
      inProgressById.value = nextInProgress
      applyThreadFlags()
    }

    // Pending request rows are maintained in a separate bridge-local map and
    // therefore are not removed by the reducer's `activeRequest: null`
    // observation alone.  An idle session is authoritative for every client,
    // so clear stale approval/input chips for selected and non-selected rows.
    for (const thread of threads) {
      if (thread.sessionActivityKnown === true && thread.inProgress !== true) {
        clearPendingServerRequestsForThread(thread.id)
      }
    }
  }

  function reconcileThreadSessionActivity(
    threadId: string,
    snapshot: ThreadStatusSnapshot,
  ): void {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return

    sessionActivityByThreadId.set(normalizedThreadId, snapshot)

    if (snapshot.inProgress) {
      if (inProgressById.value[normalizedThreadId] !== true) {
        inProgressById.value = {
          ...inProgressById.value,
          [normalizedThreadId]: true,
        }
        applyThreadFlags()
      }
      return
    }

    // Keep the local active bit until `setThreadInProgress(false)` consumes
    // the authoritative idle snapshot.  This preserves the cleanup path for
    // live overlays and interrupt persistence gates.
  }

  async function loadPersistedQueueStateIfNeeded(): Promise<void> {
    if (hasLoadedPersistedQueueState) return
    try {
      const readVersionByThreadId = new Map(queueMutationVersionByThreadId)
      const localStateAtRead = queuedMessagesByThreadId.value
      const serverState = await getThreadQueueState()
      // Do not let startup hydration overwrite a queue mutation submitted
      // while the initial read was in flight.
      const mergedState: Record<string, QueuedMessage[]> = { ...serverState }
      const threadIds = new Set([
        ...Object.keys(localStateAtRead),
        ...Object.keys(serverState),
        ...queueMutationVersionByThreadId.keys(),
      ])
      for (const threadId of threadIds) {
        const readVersion = readVersionByThreadId.get(threadId) ?? 0
        if ((queueMutationVersionByThreadId.get(threadId) ?? 0) !== readVersion) {
          // A mutation raced the read.  Keep its local optimistic state when
          // available; an enqueue may not have populated local state yet, in
          // which case its mutation response will reconcile this thread.
          const localQueue = queuedMessagesByThreadId.value[threadId]
          if (localQueue) mergedState[threadId] = localQueue
          else delete mergedState[threadId]
        }
      }
      queuedMessagesByThreadId.value = mergedState
      for (const [threadId, queue] of Object.entries(queuedMessagesByThreadId.value)) {
        updateTaskQueueSnapshot(threadId, queue)
      }
      hasLoadedPersistedQueueState = true
    } catch {
      // Backend queue state is optional during startup.  Keep the flag false
      // so a later refresh can recover from a transient bridge failure.
    }
  }

  function removeArchivedThreadFromLoadedLists(threadId: string): void {
    loadedThreadListGroups = removeThreadFromGroups(loadedThreadListGroups, threadId)
    sourceGroups.value = removeThreadFromGroups(sourceGroups.value, threadId)
    inProgressById.value = omitKey(inProgressById.value, threadId)
    loadedSessionRevisionByThreadId.value = omitKey(loadedSessionRevisionByThreadId.value, threadId)
    sessionActivityByThreadId.delete(threadId)
    lastObservedThreadStatusById.delete(threadId)
    liveStateRetryByThreadId.delete(threadId)
    applyThreadFlags()
  }

  function mergeThreadGroupPages(previous: UiProjectGroup[], incoming: UiProjectGroup[]): UiProjectGroup[] {
    if (previous.length === 0) return incoming
    if (incoming.length === 0) return previous

    const threadById = new Map<string, UiThread>()
    for (const thread of flattenThreads(previous)) {
      threadById.set(thread.id, thread)
    }
    for (const thread of flattenThreads(incoming)) {
      threadById.set(thread.id, thread)
    }
    const groupsByProject = new Map<string, UiThread[]>()
    for (const thread of threadById.values()) {
      const existing = groupsByProject.get(thread.projectName)
      if (existing) existing.push(thread)
      else groupsByProject.set(thread.projectName, [thread])
    }

    return Array.from(groupsByProject.entries())
      .map(([projectName, threads]) => ({
        projectName,
        threads: threads.sort(
          (first, second) => new Date(second.updatedAtIso).getTime() - new Date(first.updatedAtIso).getTime(),
        ),
      }))
      .sort((first, second) => {
        const firstUpdated = new Date(first.threads[0]?.updatedAtIso ?? 0).getTime()
        const secondUpdated = new Date(second.threads[0]?.updatedAtIso ?? 0).getTime()
        return secondUpdated - firstUpdated
      })
  }

  function scheduleRemainingThreadPages(rootsState: WorkspaceRootsState | null = loadedThreadListRootsState): void {
    if (!threadListNextCursor || isLoadingRemainingThreadPages) return

    loadedThreadListRootsState = rootsState

    if (typeof window === 'undefined') {
      void loadRemainingThreadPages(rootsState)
      return
    }

    // A forced first-page refresh runs frequently while a task is active.
    // Keep the already scheduled low-priority page load instead of pushing it
    // out on every refresh; otherwise the timer can be perpetually starved.
    if (threadListBackgroundTimer !== null) return

    threadListBackgroundTimer = window.setTimeout(() => {
      threadListBackgroundTimer = null
      if (!threadListNextCursor) return
      void loadRemainingThreadPages(loadedThreadListRootsState)
    }, BACKGROUND_THREAD_PAGINATION_DELAY_MS)
  }

  async function loadRemainingThreadPages(rootsState: WorkspaceRootsState | null): Promise<void> {
    if (isLoadingRemainingThreadPages || !threadListNextCursor) return
    isLoadingRemainingThreadPages = true

    try {
      const page = await getThreadGroupsPage(threadListNextCursor, getBackgroundThreadListLimit())
      threadListNextCursor = page.nextCursor
      hasLoadedAllThreadPages = page.nextCursor === null
      isThreadListFullyLoaded.value = hasLoadedAllThreadPages
      loadedThreadListGroups = mergeThreadGroupPages(loadedThreadListGroups, page.groups)
      applyThreadGroups(loadedThreadListGroups, rootsState)
    } catch {
      // Keep the first page usable; a later refresh can retry remaining pages.
    } finally {
      isLoadingRemainingThreadPages = false
      if (threadListNextCursor) {
        scheduleRemainingThreadPages(rootsState)
      }
    }
  }

  async function loadThreads(options: { force?: boolean } = {}) {
    if (loadThreadsPromise) {
      await loadThreadsPromise
      return
    }
    if (
      options.force !== true &&
      hasLoadedThreads.value &&
      Date.now() - lastThreadListLoadAt < RECENT_THREAD_LIST_LOAD_REUSE_MS
    ) {
      return
    }

    loadThreadsPromise = (async () => {
    if (!hasLoadedThreads.value) {
      isLoadingThreads.value = true
    }

    try {
      const [page, rootsState] = await Promise.all([
        getThreadGroupsPage(),
        loadWorkspaceRootsStateForThreadList(),
        loadThreadTitleCacheIfNeeded({ force: options.force === true }),
      ])
      loadedThreadListRootsState = rootsState
      const groups = page.groups
      loadedThreadListGroups = hasLoadedThreads.value
        ? mergeThreadGroupPages(loadedThreadListGroups, groups)
        : groups
      threadListNextCursor = hasLoadedThreads.value && !hasLoadedAllThreadPages
        ? threadListNextCursor
        : page.nextCursor
      hasLoadedAllThreadPages = page.nextCursor === null
      isThreadListFullyLoaded.value = hasLoadedAllThreadPages
      await hydrateWorkspaceRootsStateIfNeeded(groups, rootsState)

      applyThreadGroups(loadedThreadListGroups, rootsState)
      hasLoadedThreads.value = true
      lastThreadListLoadAt = Date.now()
      if (!hasLoadedAllThreadPages) {
        scheduleRemainingThreadPages(rootsState)
      }

      const flatThreads = flattenThreads(projectGroups.value)
      pruneThreadScopedState(flatThreads)

      const currentExists = flatThreads.some((thread) => thread.id === selectedThreadId.value)

      if (!currentExists && !selectedThreadId.value) {
        setSelectedThreadId(flatThreads[0]?.id ?? '')
      }
    } finally {
      isLoadingThreads.value = false
    }
    })().finally(() => {
      loadThreadsPromise = null
    })

    await loadThreadsPromise
  }

  async function loadMessages(
    threadId: string,
    options: { silent?: boolean; force?: boolean; preferLiveState?: boolean; fast?: boolean } = {},
  ) {
    if (!threadId) {
      return
    }
    const recentLoadFailure =
      Date.now() - (lastMessageLoadFailureAtByThreadId.get(threadId) ?? 0) < RECENT_THREAD_MESSAGE_LOAD_REUSE_MS
    if (
      options.force !== true
      && turnErrorByThreadId.value[threadId]?.transient
      && (options.silent === true || recentLoadFailure)
    ) {
      return
    }

    const existingLoad = loadMessagePromiseByThreadId.get(threadId)
    if (existingLoad) {
      await existingLoad
      return
    }

    const hadLoadedMessagesBeforeCache = loadedMessagesByThreadId.value[threadId] === true
    const shouldShowLoading = options.silent !== true && !hadLoadedMessagesBeforeCache
    if (shouldShowLoading) {
      isLoadingMessages.value = true
    }

    const loadPromise = (async () => {
      try {
        let restoredAndroidCache: AndroidConversationCacheRecord | null = null
        if (!androidCacheRestoreAttemptedByThreadId.has(threadId)) {
          androidCacheRestoreAttemptedByThreadId.add(threadId)
          restoredAndroidCache = await readAndroidConversationCache(threadId)
          if (restoredAndroidCache && (persistedMessagesByThreadId.value[threadId] ?? []).length === 0) {
            if (restoredAndroidCache.requiresHydration) androidCacheNeedsHydrationByThreadId.add(threadId)
            // Restore only persisted conversation rows. Live overlays, task
            // state, queues, and pending requests always come from the server.
            persistedMessagesByThreadId.value = {
              ...persistedMessagesByThreadId.value,
              [threadId]: restoredAndroidCache.messages,
            }
            loadedMessagesByThreadId.value = {
              ...loadedMessagesByThreadId.value,
              [threadId]: true,
            }
            loadedVersionByThreadId.value = {
              ...loadedVersionByThreadId.value,
              [threadId]: restoredAndroidCache.updatedAtIso,
            }
            loadedSessionRevisionByThreadId.value = {
              ...loadedSessionRevisionByThreadId.value,
              [threadId]: restoredAndroidCache.sessionRevision,
            }
            hasMoreOlderMessagesByThreadId.value = {
              ...hasMoreOlderMessagesByThreadId.value,
              [threadId]: restoredAndroidCache.hasMoreOlder,
            }
          }
        }
      const version = currentThreadVersion(threadId)
      const loadedVersion = loadedVersionByThreadId.value[threadId] ?? ''
      const sessionRevision = currentThreadSessionRevision(threadId)
      const loadedSessionRevision = loadedSessionRevisionByThreadId.value[threadId] ?? ''
      const loadedRecently =
        Date.now() - (lastMessageLoadAtByThreadId.get(threadId) ?? 0) < RECENT_THREAD_MESSAGE_LOAD_REUSE_MS
      const hasSessionRevisionChange = Boolean(
        sessionRevision && sessionRevision !== loadedSessionRevision,
      )
      const cacheRevisionMatches = restoredAndroidCache === null || (
        Boolean(sessionRevision && restoredAndroidCache.sessionRevision)
          ? sessionRevision === restoredAndroidCache.sessionRevision
          : Boolean(version && restoredAndroidCache.updatedAtIso && version === restoredAndroidCache.updatedAtIso)
      )
      const cacheNeedsHydration = androidCacheNeedsHydrationByThreadId.has(threadId)
      const shouldPreferLiveState = options.preferLiveState === true && !cacheNeedsHydration
      const canReuseLoadedMessages =
        !cacheNeedsHydration && options.force !== true && cacheRevisionMatches && !hasSessionRevisionChange
        && loadedMessagesByThreadId.value[threadId] === true &&
        (
          loadedRecently ||
          (
            (version.length === 0 || loadedVersion === version) &&
            !isTaskActiveForThread(threadId)
          )
        )

      if (canReuseLoadedMessages) {
        markThreadAsRead(threadId)
        return
      }

      // Loading an existing thread is a read-only operation.  Calling
      // thread/resume here makes every browser tab a Codex writer and causes
      // the app-server's active-writer lock when a second device opens the
      // same in-progress thread.  Writes still resume explicitly in
      // startTurnForThread below, behind the server-side writer path.
      const initialSettingsRevision = settingsRevision.get(threadId)
      const initialRequestVersion = pendingServerRequestMutationVersion
      let detail: Awaited<ReturnType<typeof getThreadDetail>> & Partial<ThreadLiveState>
      let liveStateErrorObserved = false
      let loadedFastSnapshot = false
      if (shouldPreferLiveState) {
        try {
          // A status transition or session revision change can be produced by
          // another Codex process whose app-server snapshot is stale.  Read
          // the bridge's live state first so the final assistant text is not
          // lost when the ordinary thread/read still reports the old turns.
          const liveDetail = await getThreadLiveState(threadId)
          liveStateErrorObserved = Boolean(liveDetail.liveStateError)
          // The live endpoint can return a diagnostic envelope when the
          // app-server is temporarily unavailable.  Do not treat that empty
          // envelope as an authoritative conversation and erase cached turns.
          if (liveDetail.liveStateError && liveDetail.messages.length === 0) {
            detail = await getThreadDetail(threadId)
          } else {
            detail = liveDetail
          }
        } catch {
          liveStateErrorObserved = true
          detail = await getThreadDetail(threadId)
        }
      } else {
        // A full thread/read has to materialize the entire session JSONL in
        // app-server.  Use the bounded session-tail projection for the first
        // paint, then hydrate commands and older turns asynchronously.  A
        // forced refresh always bypasses this path so it remains authoritative
        // after a task completes or a stream gap is detected.
        if (!cacheNeedsHydration && options.fast !== false && options.force !== true) {
          try {
            detail = await getThreadFastDetail(threadId)
            loadedFastSnapshot = detail.partial === true
          } catch {
            detail = await getThreadDetail(threadId)
          }
        } else {
          detail = await getThreadDetail(threadId)
        }
        if (detail.inProgress && !loadedFastSnapshot && !cacheNeedsHydration) {
          try {
            // The live endpoint merges the app-server snapshot with items and
            // command output observed since the last persisted read.  It is a
            // read-only supplement and must never resume the thread.
            const liveDetail = await getThreadLiveState(threadId)
            if (!liveDetail.liveStateError || liveDetail.messages.length > 0) {
              detail = liveDetail
            }
          } catch {
            // Keep the ordinary thread/read result when the live cache is
            // temporarily unavailable.
          }
        }
      }

      if (!pendingSettings.has(threadId) && speedStatusByContext.value[threadId] !== 'saving'
        && initialSettingsRevision === settingsRevision.get(threadId)) {
        receiveSettings(threadId, detail)
      }
      const {
        messages: nextMessages,
        inProgress: detailInProgress,
        activeTurnId,
        terminalTurnId: detailTerminalTurnId,
        turnIndexByTurnId,
        sessionRevision: detailSessionRevision,
        sessionActivityKnown,
      } = detail
      const detailStreamCursor = 'streamCursor' in detail && detail.streamCursor && typeof detail.streamCursor === 'object'
        ? detail.streamCursor as TaskSnapshot['streamCursor']
        : undefined
      const previousTaskSnapshot = taskSnapshotsByThreadId.value[threadId]
      // A stream cursor only proves that the bridge can describe its own
      // event buffer; it does not make a diagnostic live-state envelope
      // authoritative.  If the live read failed and no shared session marker
      // was available, retain the previous lifecycle until a clean poll.
      const hasSharedTaskAuthority = sessionActivityKnown === true
        || (!liveStateErrorObserved && Boolean(detailStreamCursor))
      const previousSessionIsActive = Boolean(
        previousTaskSnapshot
        && ['starting', 'running', 'waiting_approval', 'waiting_user_input', 'steering'].includes(previousTaskSnapshot.state),
      )
      // A plain thread/read is an app-server projection and may lag a
      // desktop writer.  Never let its idle result clear a newer local live
      // snapshot; live/fast endpoints carry the shared session marker or
      // stream cursor needed to make that transition authoritative.
      const preservePreviousActiveTask = previousSessionIsActive
        && !hasSharedTaskAuthority
        && Boolean(previousTaskSnapshot?.streamCursor || previousTaskSnapshot?.activeTurnId)
        && detailInProgress === false
      const inProgress = preservePreviousActiveTask ? true : detailInProgress
      const effectiveActiveTurnId = preservePreviousActiveTask
        ? previousTaskSnapshot?.activeTurnId || undefined
        : activeTurnId || (hasSharedTaskAuthority || !previousSessionIsActive ? '' : undefined)
      updateTaskSnapshot({
        threadId,
        inProgress,
        activeTurnId: effectiveActiveTurnId,
        terminalTurnId: detailTerminalTurnId,
        streamCursor: detailStreamCursor,
        error: 'error' in detail && (typeof detail.error === 'string' || detail.error === null) ? detail.error : undefined,
        terminalState: hasSharedTaskAuthority && (detail.taskState === 'completed' || detail.taskState === 'failed' || detail.taskState === 'canceled')
          ? detail.taskState : undefined,
        terminalError: hasSharedTaskAuthority ? detail.error ?? undefined : undefined,
        revision: detailSessionRevision,
        fullHydrationDeferred: detail.fullHydrationDeferred,
      })
      if ('taskState' in detail && detail.taskState) {
        const current = taskSnapshotsByThreadId.value[threadId]
        const detailQueueDepth = typeof detail.queueDepth === 'number'
          ? Math.max(0, Math.trunc(detail.queueDepth))
          : current?.queueDepth ?? 0
        const preservesQueuedTask = current?.state === 'queued'
          && !hasSharedTaskAuthority
          && detail.taskState !== 'queued'
        const terminalProjectionCanApply = !previousSessionIsActive
          && (detail.taskState === 'failed' || detail.taskState === 'canceled' || detailQueueDepth === 0)
        const streamCursorIsStale = Boolean(
          previousTaskSnapshot?.streamCursor
          && detailStreamCursor
          && previousTaskSnapshot.streamCursor.streamEpoch
          && detailStreamCursor.streamEpoch === previousTaskSnapshot.streamCursor.streamEpoch
          && detailStreamCursor.latestSeq < previousTaskSnapshot.streamCursor.latestSeq,
        )
        const canApplyProjectedTaskState = Boolean(
          current
          && !preservePreviousActiveTask
          && !preservesQueuedTask
          && !streamCursorIsStale
          && (hasSharedTaskAuthority || !previousTaskSnapshot || terminalProjectionCanApply),
        )
        if (canApplyProjectedTaskState && current) {
          if (inProgress && detail.pendingQuestions && !liveStateErrorObserved
            && initialRequestVersion === pendingServerRequestMutationVersion
            && (!lastStreamEpoch || !detailStreamCursor || detailStreamCursor.streamEpoch === lastStreamEpoch)) {
            reconcileOptionalQuestions(threadId, current.activeTurnId, detail.pendingQuestions)
          }
          taskSnapshotsByThreadId.value = {
            ...taskSnapshotsByThreadId.value,
            [threadId]: {
              ...current,
              state: detail.taskState,
              currentActivity: detail.currentActivity ?? current.currentActivity,
              progress: detail.progress?.turnId === current.activeTurnId ? detail.progress : current.progress,
              queueDepth: detail.queueDepth ?? current.queueDepth,
              activeRequest: detail.activeRequest === undefined ? current.activeRequest : detail.activeRequest,
              writerClient: detail.writerClient === undefined ? current.writerClient : detail.writerClient,
              startedAt: detail.startedAt === undefined ? current.startedAt : detail.startedAt,
              finishedAt: detail.finishedAt === undefined ? current.finishedAt : detail.finishedAt,
              fullHydrationDeferred: detail.fullHydrationDeferred === undefined
                ? current.fullHydrationDeferred
                : detail.fullHydrationDeferred,
              error: detail.error === undefined ? current.error : detail.error,
              timeline: detail.timeline ?? current.timeline,
            },
          }
          applyThreadFlags()
        }
      }
      const terminalTaskState = 'taskState' in detail && (
        detail.taskState === 'completed' || detail.taskState === 'failed' || detail.taskState === 'canceled'
      )
      const hasAuthoritativeRequestState = 'activeRequest' in detail
      if ((!preservePreviousActiveTask && terminalTaskState) || (hasAuthoritativeRequestState && detail.activeRequest === null)) {
        // The pending-request endpoint is bridge-local.  A desktop writer or
        // a restart can finish the task without emitting a matching resolved
        // notification to this browser, so reconcile the local map from the
        // authoritative snapshot before deriving sidebar flags.
        clearPendingServerRequestsForThread(threadId, inProgress)
      }
      const observedSessionRevision = detailSessionRevision?.trim() || sessionRevision
      if (sessionActivityKnown === true || observedSessionRevision) {
        reconcileThreadSessionActivity(threadId, {
          inProgress,
          revision: observedSessionRevision,
          terminalState: detail.taskState === 'failed' || detail.taskState === 'canceled' || detail.taskState === 'completed'
            ? detail.taskState
            : '',
          terminalTurnId: detail.terminalTurnId,
          terminalError: detail.error ?? undefined,
        })
      }
      hasMoreOlderMessagesByThreadId.value = {
        ...hasMoreOlderMessagesByThreadId.value,
        [threadId]: detail.hasMoreOlder === true,
      }
      markThreadMessagesPersisted(threadId, nextMessages)
      replaceTurnIndexLookupForThread(threadId, turnIndexByTurnId)
      rebindLiveFileChangeTurnIndices(threadId)
      const cachedPersisted = persistedMessagesByThreadId.value[threadId] ?? []
      // Truncated cache rows are only a preview. After a successful official
      // page read, keep its complete items and paginate omitted older turns.
      // Retaining clipped rows here would make their missing text permanent.
      const previousPersisted = cacheNeedsHydration
        ? cachedPersisted.filter((message) => message.messageType === 'userMessage.optimistic')
        : cachedPersisted
      if (cacheNeedsHydration) androidCacheNeedsHydrationByThreadId.delete(threadId)
      const incomingProjectionIsPartial = detail.hasMoreOlder === true
        || detail.partial === true
        || detail.fullHydrationDeferred === true
      const mergedMessages = mergeMessages(previousPersisted, nextMessages, {
        // Full snapshots can remove stale live rows after a task settles, but
        // bounded/partial projections must never delete history already
        // painted from a fuller read.  They are only an additive update until
        // the user explicitly paginates or a complete snapshot arrives.
        preserveMissing:
          incomingProjectionIsPartial
          || (liveStateErrorObserved && nextMessages.length === 0)
          || (options.silent === true && options.force !== true)
          || hasOptimisticUserMessages(previousPersisted),
        // A fast session-tail projection may omit command/skill items inside
        // a covered turn. Only complete official turn pages replace that
        // window authoritatively; bounded previews must retain richer rows.
        preserveOnlyOlder: incomingProjectionIsPartial && !loadedFastSnapshot && detail.fullHydrationDeferred !== true,
      })
      setPersistedMessagesForThread(threadId, mergedMessages)

      const previousLiveAgent = liveAgentMessagesByThreadId.value[threadId] ?? []
      if (inProgress) {
        const nextLiveAgent = removeRedundantLiveAgentMessages(previousLiveAgent, nextMessages)
        setLiveAgentMessagesForThread(threadId, nextLiveAgent)
      } else {
        clearLiveAgentMessagesForThread(threadId)
      }
      removeLiveCommandsPersistedIn(threadId, nextMessages)
      removeLiveFileChangesPersistedIn(threadId, nextMessages)

      loadedMessagesByThreadId.value = {
        ...loadedMessagesByThreadId.value,
        [threadId]: true,
      }
      lastMessageLoadAtByThreadId.set(threadId, Date.now())
      lastMessageLoadFailureAtByThreadId.delete(threadId)

      if (version) {
        loadedVersionByThreadId.value = {
          ...loadedVersionByThreadId.value,
          [threadId]: version,
        }
      }
      if (observedSessionRevision) {
        loadedSessionRevisionByThreadId.value = {
          ...loadedSessionRevisionByThreadId.value,
          [threadId]: observedSessionRevision,
        }
      }
      if (shouldPreferLiveState) {
        if (liveStateErrorObserved) {
          liveStateRetryByThreadId.add(threadId)
        } else {
          liveStateRetryByThreadId.delete(threadId)
        }
      }
      setThreadInProgress(threadId, inProgress)
      clearTransientTurnErrorForThread(threadId)
      if (effectiveActiveTurnId) {
        activeTurnIdByThreadId.value = {
          ...activeTurnIdByThreadId.value,
          [threadId]: effectiveActiveTurnId,
        }
      } else if (activeTurnIdByThreadId.value[threadId]) {
        activeTurnIdByThreadId.value = omitKey(activeTurnIdByThreadId.value, threadId)
      }
      if (!inProgress) {
        clearCompletedTurnLiveState(threadId)
      }
      markThreadAsRead(threadId)
      // Large rollouts opt out of background full hydration.  Their bounded
      // observer projection remains the live conversation view and older
      // turns are fetched only when the user explicitly asks for them.
      if (loadedFastSnapshot && detail.fullHydrationDeferred !== true) {
        // Do not make the user wait for a complete app-server materialization.
        // Schedule after this load promise settles; scheduling inline would
        // observe the in-flight promise and await itself forever.
        setTimeout(() => {
          // A user can tap through several tasks before a full app-server
          // read completes.  Only hydrate a fast snapshot in the background
          // if it is still the visible task; a later selection can request
          // the same full snapshot when needed.
          if (selectedThreadId.value !== threadId) return
          void loadMessages(threadId, {
            silent: true,
            force: true,
            fast: false,
            preferLiveState: inProgress,
          }).catch(() => {
            // The fast snapshot is still useful when the background hydration
            // races a desktop writer or a transient app-server restart.
          })
        }, FAST_THREAD_BACKGROUND_HYDRATION_DELAY_MS)
      }
      } catch (unknownError) {
        const message = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
        if (selectedThreadId.value === threadId) {
          setTurnErrorForThread(threadId, message, { transient: true })
        }
        lastMessageLoadFailureAtByThreadId.set(threadId, Date.now())
        throw unknownError
      } finally {
      if (shouldShowLoading) {
        isLoadingMessages.value = false
      }
      }
    })().finally(() => {
      loadMessagePromiseByThreadId.delete(threadId)
    })

    loadMessagePromiseByThreadId.set(threadId, loadPromise)
    await loadPromise
  }

  async function loadOlderMessages(threadId: string = selectedThreadId.value): Promise<void> {
    if (!threadId) return
    if (loadingOlderMessagesByThreadId.value[threadId] === true) return
    if (hasMoreOlderMessagesByThreadId.value[threadId] !== true) return

    const beforeTurnId = getFirstPersistedTurnId(threadId)
    if (!beforeTurnId) {
      hasMoreOlderMessagesByThreadId.value = {
        ...hasMoreOlderMessagesByThreadId.value,
        [threadId]: false,
      }
      return
    }

    loadingOlderMessagesByThreadId.value = {
      ...loadingOlderMessagesByThreadId.value,
      [threadId]: true,
    }

    try {
      const page = await getOlderThreadMessages(threadId, beforeTurnId)
      const previousPersisted = persistedMessagesByThreadId.value[threadId] ?? []
      const mergedMessages = mergeMessages(page.messages, previousPersisted, { preserveMissing: true })
      setPersistedMessagesForThread(threadId, mergedMessages)
      replaceTurnIndexLookupForThread(threadId, {
        ...(turnIndexByTurnIdByThreadId.value[threadId] ?? {}),
        ...page.turnIndexByTurnId,
      })
      rebindLiveFileChangeTurnIndices(threadId)
      hasMoreOlderMessagesByThreadId.value = {
        ...hasMoreOlderMessagesByThreadId.value,
        [threadId]: page.hasMoreOlder,
      }
    } catch (loadError) {
      error.value = loadError instanceof Error ? loadError.message : 'Failed to load earlier messages'
      throw loadError
    } finally {
      loadingOlderMessagesByThreadId.value = {
        ...loadingOlderMessagesByThreadId.value,
        [threadId]: false,
      }
    }
  }

  async function ensureThreadMessagesLoaded(threadId: string, options: { silent?: boolean } = {}): Promise<void> {
    if (!threadId) return
    if (loadedMessagesByThreadId.value[threadId] === true) return
    if (options.silent === true && turnErrorByThreadId.value[threadId]?.transient) return
    await loadMessages(threadId, options)
  }

  async function refreshSkills(options: { force?: boolean } = {}): Promise<void> {
    const selectedCwd = selectedThread.value?.cwd?.trim() ?? ''
    const skillsLoadKey = selectedCwd || '__global__'
    if (refreshSkillsPromise) {
      await refreshSkillsPromise
      return
    }
    if (
      options.force !== true &&
      hasLoadedSkills &&
      lastSkillsLoadKey === skillsLoadKey &&
      Date.now() - lastSkillsLoadAt < RECENT_SKILLS_LOAD_REUSE_MS
    ) {
      return
    }

    refreshSkillsPromise = (async () => {
      try {
        installedSkills.value = await getSkillsList(selectedCwd ? [selectedCwd] : undefined)
        hasLoadedSkills = true
        lastSkillsLoadAt = Date.now()
        lastSkillsLoadKey = skillsLoadKey
      } catch {
        // keep previous skills on failure
      } finally {
        refreshSkillsPromise = null
      }
    })()

    await refreshSkillsPromise
  }

  async function refreshAncillaryState(
    options: { providerChanged?: boolean; includeProviderModels?: boolean } = {},
  ): Promise<void> {
    await Promise.allSettled([
      refreshModelPreferences({
        providerChanged: options.providerChanged,
        includeProviderModels: options.includeProviderModels,
      }),
      refreshRateLimits(),
      refreshCollaborationModes(),
      refreshSkills(),
    ])
  }

  function scheduleAncillaryStateRefresh(
    options: { providerChanged?: boolean; includeProviderModels?: boolean } = {},
  ): void {
    const run = () => {
      void refreshAncillaryState(options)
    }

    if (typeof window === 'undefined') {
      run()
      return
    }

    window.setTimeout(run, 0)
  }

  async function refreshAll(
    options: { includeSelectedThreadMessages?: boolean; awaitAncillaryRefreshes?: boolean; providerChanged?: boolean; forceThreadRefresh?: boolean } = {},
  ) {
    error.value = ''
    codexCliMissingError.value = ''
    const includeSelectedThreadMessages = options.includeSelectedThreadMessages !== false
    const awaitAncillaryRefreshes = options.awaitAncillaryRefreshes === true

    try {
      await loadPersistedQueueStateIfNeeded()
      await loadThreads({ force: options.forceThreadRefresh === true })
      void loadThreadGoal(selectedThreadId.value, { force: options.forceThreadRefresh === true })
      if (includeSelectedThreadMessages) {
        try {
          await loadMessages(selectedThreadId.value)
        } catch (unknownError) {
          error.value = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
        }
      }
      if (awaitAncillaryRefreshes) {
        await refreshAncillaryState({
          providerChanged: options.providerChanged,
          includeProviderModels: options.providerChanged === true || awaitAncillaryRefreshes,
        })
      } else {
        scheduleAncillaryStateRefresh({
          providerChanged: options.providerChanged,
          includeProviderModels: false,
        })
      }
    } catch (unknownError) {
      error.value = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      if (isCodexCliMissingError(unknownError)) {
        codexCliMissingError.value = CODEX_CLI_MISSING_MESSAGE
      } else {
        codexCliMissingError.value = ''
      }
    }
  }

  async function selectThread(threadId: string): Promise<SelectThreadResult> {
    setSelectedThreadId(threadId)
    void loadThreadGoal(threadId)

    try {
      await loadMessages(threadId)
      // Message hydration is the critical path when switching tasks.  Model,
      // provider and skills metadata are ancillary and can refresh in the
      // background; waiting for them made a healthy thread look stuck on
      // "Loading messages..." whenever a provider endpoint was slow.
      void refreshModelPreferences({ includeProviderModels: true })
      void refreshSkills()
      return 'ok'
    } catch (unknownError) {
      const message = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      error.value = message
      const result = isThreadNotFoundError(unknownError) ? 'not-found' : 'error'
      if (threadId.trim()) {
        setTurnErrorForThread(threadId, message, { transient: true })
      }
      return result
    }
  }

  async function archiveThreadById(threadId: string) {
    const wasSelectedThread = selectedThreadId.value === threadId
    const nextSelectedThreadId = wasSelectedThread
      ? findAdjacentThreadId(flattenThreads(projectGroups.value), threadId)
      : ''

    if (wasSelectedThread) {
      setSelectedThreadId(nextSelectedThreadId)
      if (nextSelectedThreadId) {
        void loadMessages(nextSelectedThreadId, { silent: true })
      }
    }

    try {
      await archiveThread(threadId)
      removeArchivedThreadFromLoadedLists(threadId)
      await loadThreads()

      if (wasSelectedThread && nextSelectedThreadId && selectedThreadId.value === nextSelectedThreadId) {
        await ensureThreadMessagesLoaded(nextSelectedThreadId, { silent: true })
      }
    } catch (unknownError) {
      error.value = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
    }
  }

  async function renameThreadById(threadId: string, threadName: string) {
    const normalizedName = threadName.trim()
    if (!threadId || !normalizedName) return

    try {
      await renameThread(threadId, normalizedName)
      threadTitleById.value = { ...threadTitleById.value, [threadId]: normalizedName }
      applyThreadFlags()
      void persistThreadTitle(threadId, normalizedName)
    } catch (unknownError) {
      error.value = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
    }
  }

  function setForkStatus(threadId: string, turnId: string, status: ThreadForkStatus | null): void {
    if (!threadId.trim() || !turnId.trim()) return
    const key = forkStatusKey(threadId, turnId)
    const current = forkStatusByKey.value[key]
    if (!status) {
      if (!current) return
      forkStatusByKey.value = omitKey(forkStatusByKey.value, key)
      return
    }
    if (current?.state === status.state && current.error === status.error) return
    forkStatusByKey.value = {
      ...forkStatusByKey.value,
      [key]: status,
    }
  }

  function readForkTargetState(threadId: string, turnId: string): 'inProgress' | 'terminal' | 'unknown' {
    const normalizedThreadId = threadId.trim()
    const normalizedTurnId = turnId.trim()
    if (!normalizedThreadId || !normalizedTurnId) return 'unknown'

    // A target turn can be represented by persisted assistant messages,
    // live assistant messages, or command/plan items.  Any in-progress marker
    // wins over a terminal marker because a stale terminal projection must not
    // race an active turn's writer.
    const messages = [
      ...(persistedMessagesByThreadId.value[normalizedThreadId] ?? []),
      ...(liveAgentMessagesByThreadId.value[normalizedThreadId] ?? []),
      ...(liveCommandsByThreadId.value[normalizedThreadId] ?? []),
      ...(livePlanMessagesByThreadId.value[normalizedThreadId] ?? []),
      ...(liveFileChangeMessagesByThreadId.value[normalizedThreadId] ?? []),
    ]
    const statuses = messages
      .filter((message) => message.turnId?.trim() === normalizedTurnId)
      .map((message) => message.turnStatus)
      .filter((status): status is NonNullable<UiMessage['turnStatus']> => Boolean(status))

    if (statuses.includes('inProgress')) return 'inProgress'

    const activeTurnId = activeTurnIdByThreadId.value[normalizedThreadId]
      || taskSnapshotsByThreadId.value[normalizedThreadId]?.activeTurnId
      || ''
    if (activeTurnId === normalizedTurnId && isSessionActiveForThread(normalizedThreadId)) {
      return 'inProgress'
    }

    if (statuses.some((status) => status === 'completed' || status === 'failed' || status === 'interrupted')) {
      return 'terminal'
    }
    return 'unknown'
  }

  async function forkThreadById(threadId: string): Promise<string> {
    const sourceThreadId = threadId.trim()
    if (!sourceThreadId) return ''

    const sourceThread = flattenThreads(sourceGroups.value).find((row) => row.id === sourceThreadId)
    const sourceCwd = sourceThread?.cwd?.trim() ?? ''
    const sourceTitle = sourceThread?.title?.trim() ?? 'Forked chat'
    const selectedModel = selectedModelIdByContext.value[sourceThreadId] ? readModelIdForThread(sourceThreadId) : ''
    error.value = ''

    try {
      const forkedThread = await forkThread(sourceThreadId, sourceCwd || undefined, selectedModel || undefined)
      const nextThreadId = forkedThread.threadId.trim()
      if (!nextThreadId) return ''

      insertOptimisticThread(nextThreadId, sourceCwd, sourceTitle)
      setThreadModelId(nextThreadId, forkedThread.model)
      resumedThreadById.value = {
        ...resumedThreadById.value,
        [nextThreadId]: true,
      }
      setSelectedThreadId(nextThreadId)
      await loadThreads()
      await loadMessages(nextThreadId)
      return nextThreadId
    } catch (unknownError) {
      error.value = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      return ''
    }
  }

  async function forkThreadFromTurn(threadId: string, turnId: string): Promise<string> {
    const normalizedThreadId = threadId.trim()
    const normalizedTurnId = turnId.trim()
    if (!normalizedThreadId || !normalizedTurnId) return ''

    const statusKey = forkStatusKey(normalizedThreadId, normalizedTurnId)
    if (forkStatusByKey.value[statusKey]?.state === 'creating') {
      return ''
    }

    error.value = ''
    setForkStatus(normalizedThreadId, normalizedTurnId, { state: 'creating', error: '' })

    if (loadedMessagesByThreadId.value[normalizedThreadId] !== true) {
      try {
        await loadMessages(normalizedThreadId)
      } catch (unknownError) {
        const message = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
        error.value = message
        setForkStatus(normalizedThreadId, normalizedTurnId, { state: 'failed', error: message })
        return ''
      }
    }

    if (readForkTargetState(normalizedThreadId, normalizedTurnId) === 'inProgress') {
      const message = 'This response is still running. Finish it before creating a fork.'
      error.value = message
      setForkStatus(normalizedThreadId, normalizedTurnId, { state: 'failed', error: message })
      return ''
    }

    const sourceThread = flattenThreads(sourceGroups.value).find((row) => row.id === normalizedThreadId) ?? null

    try {
      const forked = await forkThreadAtTurn(normalizedThreadId, normalizedTurnId)
      const forkedThreadId = forked.threadId.trim()
      if (!forkedThreadId) {
        throw new Error('thread/fork did not return a thread id')
      }

      const forkedCwd = forked.cwd.trim() || sourceThread?.cwd?.trim() || ''
      const forkedThreadTitle = toForkedThreadTitle(sourceThread?.title || sourceThread?.preview || 'Untitled thread')
      insertOptimisticThread(forkedThreadId, forkedCwd, forkedThreadTitle)
      setThreadModelId(forkedThreadId, forked.model)
      setPersistedMessagesForThread(forkedThreadId, forked.messages)
      loadedMessagesByThreadId.value = {
        ...loadedMessagesByThreadId.value,
        [forkedThreadId]: true,
      }
      resumedThreadById.value = {
        ...resumedThreadById.value,
        [forkedThreadId]: true,
      }
      clearLivePlansForThread(forkedThreadId)
      setLiveAgentMessagesForThread(forkedThreadId, [])
      clearLiveReasoningForThread(forkedThreadId)
      if (liveCommandsByThreadId.value[forkedThreadId]) {
        liveCommandsByThreadId.value = omitKey(liveCommandsByThreadId.value, forkedThreadId)
      }
      setTurnSummaryForThread(forkedThreadId, null)
      setTurnActivityForThread(forkedThreadId, null)
      setTurnErrorForThread(forkedThreadId, null)
      setThreadInProgress(forkedThreadId, false)

      await renameThreadById(forkedThreadId, forkedThreadTitle)
      setSelectedThreadId(forkedThreadId)
      setForkStatus(normalizedThreadId, normalizedTurnId, null)
      void loadThreads().catch(() => {})
      return forkedThreadId
    } catch (unknownError) {
      const message = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      error.value = message
      setForkStatus(normalizedThreadId, normalizedTurnId, { state: 'failed', error: message })
      return ''
    }
  }

  async function maybeReplyToPendingUserInputRequest(
    threadId: string,
    text: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    fileAttachments: FileAttachment[] = [],
  ): Promise<boolean> {
    if (!threadId || !text.trim()) return false
    if (imageUrls.length > 0 || skills.length > 0 || fileAttachments.length > 0) return false

    const requests = pendingServerRequestsByThreadId.value[threadId] ?? []
    const userInputRequests = requests.filter((request) => request.method === 'item/tool/requestUserInput' && isBlockingRequest(request))
    if (userInputRequests.length !== 1) return false

    const [request] = userInputRequests
    const questionIds = readToolRequestUserInputQuestionIds(request)
    if (questionIds.length !== 1) return false

    return respondToPendingServerRequest({
      id: request.id,
      result: {
        answers: {
          [questionIds[0]]: {
            answers: [text.trim()],
          },
        },
      },
    })
  }

  async function sendMessageToSelectedThread(
    text: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    mode: 'steer' | 'queue' = 'queue',
    fileAttachments: FileAttachment[] = [],
    queueInsertIndex?: number,
    collaborationModeOverride?: CollaborationModeKind,
  ): Promise<void> {
    if (isUpdatingSpeedMode.value) return

    const threadId = selectedThreadId.value
    const nextText = text.trim()
    if (!threadId || (!nextText && imageUrls.length === 0 && fileAttachments.length === 0)) return

    const settings = readSettings(threadId)
    const modeAtSend = collaborationModeOverride ?? selectedCollaborationMode.value
    // A new user message supersedes any pending automatic retry for this
    // thread.  This prevents the old request from racing the new one.
    clearTurnRetry(threadId)

    if (await maybeReplyToPendingUserInputRequest(threadId, nextText, imageUrls, skills, fileAttachments)) {
      return
    }

    if (!settings.model && modelIdsByProvider.value[readProviderIdForThread(threadId)]) {
      error.value = 'No current Astra or Sol model is available.'
      return
    }
    const taskSnapshot = taskSnapshotsByThreadId.value[threadId]
    let isInProgress = isTaskActiveForThread(threadId)
    let shouldQueue = isInProgress || (taskSnapshot?.queueDepth ?? 0) > 0
    const refreshedBusyState = await refreshTaskStateBeforeSend(threadId)
    if (refreshedBusyState !== null) {
      isInProgress = refreshedBusyState
      shouldQueue = refreshedBusyState
    }

    if (shouldQueue && mode === 'queue') {
      const queue = queuedMessagesByThreadId.value[threadId] ?? []
      const id = `q-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
      const queuedMessage = {
        id,
        text: nextText,
        imageUrls,
        skills,
        fileAttachments,
        ...settings,
        collaborationMode: modeAtSend,
        createdAtIso: new Date().toISOString(),
        sourceClientId: queueClientId,
        status: 'queued' as const,
        attempts: 0,
        lastError: '',
      } satisfies QueuedMessage

      // Both append and indexed insertion use the bridge's atomic endpoint so
      // two browser clients cannot overwrite each other's queued work.
      const beforeMessageId = typeof queueInsertIndex === 'number'
        ? queue[Math.max(0, Math.min(queueInsertIndex, queue.length))]?.id
        : undefined
      const mutationVersion = nextQueueMutationVersion(threadId)
      try {
        const result = beforeMessageId
          ? await enqueueThreadMessage(threadId, queuedMessage, beforeMessageId)
          : await enqueueThreadMessage(threadId, queuedMessage)
        if ((queueMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion) {
          queuedMessagesByThreadId.value = {
            ...queuedMessagesByThreadId.value,
            [threadId]: result.queue,
          }
          updateTaskQueueSnapshot(threadId, result.queue)
        } else {
          // A second local operation completed while this request was in
          // flight.  Keep its newer state and reconcile from the server.
          void processQueuedMessages(threadId)
        }
        return
      } catch (enqueueError) {
        // Never fall back to a whole-state PUT here: that stale map can erase
        // work submitted by another browser.  Reconcile the authoritative
        // queue and surface the enqueue failure so the message is not shown as
        // queued when it was not durably accepted.
        await processQueuedMessages(threadId)
        throw enqueueError
      }
    }

    if (isInProgress && mode === 'steer') {
      const turnId = activeTurnIdByThreadId.value[threadId] || taskSnapshotsByThreadId.value[threadId]?.activeTurnId
      try {
        if (!turnId) throw new Error('Cannot steer without a confirmed active turn. Refresh and try again.')
        await steerThreadTurn(threadId, turnId, nextText, imageUrls, skills, fileAttachments)
        updateTaskSnapshot({
          threadId,
          notification: { method: 'turn/steer', params: { threadId, turnId }, atIso: new Date().toISOString() },
        })
        shouldAutoScrollOnNextAgentEvent = true
      } catch (cause) {
        error.value = cause instanceof Error ? cause.message : 'Failed to steer the active turn'
        throw cause
      }
      return
    }

    error.value = ''
    shouldAutoScrollOnNextAgentEvent = true
    setTurnSummaryForThread(threadId, null)
    setTurnActivityForThread(
      threadId,
      {
        label: 'Thinking',
        details: buildPendingTurnDetails(
          settings.model, settings.effort, modeAtSend,
        ),
      },
    )
    setTurnErrorForThread(threadId, null)
    setThreadInProgress(threadId, true)
    updateTaskSnapshot({
      threadId,
      inProgress: true,
      atIso: new Date().toISOString(),
    })

    try {
      await startTurnForThread(
        threadId,
        nextText,
        imageUrls,
        skills,
        fileAttachments,
        modeAtSend, true, undefined, settings,
      )
    } catch (unknownError) {
      shouldAutoScrollOnNextAgentEvent = false
      const errorMessage = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      scheduleTurnRetry(threadId, errorMessage)
      setThreadInProgress(threadId, false)
      setTurnActivityForThread(threadId, null)
      setTurnErrorForThread(threadId, errorMessage)
      error.value = errorMessage
      throw unknownError
    }
  }

  /** Public task-center send operation. Normal messages never steer an active turn. */
  async function sendTaskMessage(
    text: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    fileAttachments: FileAttachment[] = [],
    queueInsertIndex?: number,
    collaborationModeOverride?: CollaborationModeKind,
  ): Promise<void> {
    await sendMessageToSelectedThread(
      text,
      imageUrls,
      skills,
      'queue',
      fileAttachments,
      queueInsertIndex,
      collaborationModeOverride,
    )
  }

  /** Explicit guide operation; maps to turn/steer while a turn is active. */
  async function steerTaskMessage(
    text: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    fileAttachments: FileAttachment[] = [],
    collaborationModeOverride?: CollaborationModeKind,
  ): Promise<void> {
    await sendMessageToSelectedThread(
      text,
      imageUrls,
      skills,
      'steer',
      fileAttachments,
      undefined,
      collaborationModeOverride,
    )
  }

  async function sendMessageToNewThread(
    text: string,
    cwd: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    fileAttachments: FileAttachment[] = [],
  ): Promise<string> {
    const nextText = text.trim()
    const targetCwd = cwd.trim()
    const draft = threadPreferences.value[modelContext(NEW_THREAD_COLLABORATION_MODE_CONTEXT)]
    const settings = readSettings(NEW_THREAD_COLLABORATION_MODE_CONTEXT)
    const selectedModel = settings.model
    if (!selectedModel && modelIdsByProvider.value[readProviderIdForThread('')]) {
      error.value = 'No current Astra or Sol model is available.'
      return ''
    }
    const selectedMode = selectedCollaborationMode.value
    if (!nextText && imageUrls.length === 0 && fileAttachments.length === 0) return ''

    isSendingMessage.value = true
    error.value = ''
    let threadId = ''

    try {
      const startedThread = await startThread(targetCwd || undefined, selectedModel || undefined, settings.serviceTier)
      threadId = startedThread.threadId
      if (!threadId) return ''
      setThreadModelProviderId(threadId, startedThread.modelProvider || activeProviderId.value)
      setThreadModelId(threadId, selectedModel || startedThread.model)
      threadPreferences.value[threadId] = { effort: settings.effort, serviceTier: settings.serviceTier }
      // Consume only this draft's opt-in, not a newer choice made during thread/start.
      if (draft) draft.serviceTier = null
      setSelectedCollaborationModeForThread(threadId, selectedMode)

      insertOptimisticThread(threadId, targetCwd, nextText || '[Image]')
      appendOptimisticUserMessage(threadId, nextText, imageUrls, skills, fileAttachments)
      blockInterruptUntilThreadIsPersisted(threadId)
      resumedThreadById.value = {
        ...resumedThreadById.value,
        [threadId]: true,
      }
      setSelectedThreadId(threadId)
      shouldAutoScrollOnNextAgentEvent = true
      setTurnSummaryForThread(threadId, null)
      setTurnActivityForThread(
        threadId,
        {
          label: 'Thinking',
          details: buildPendingTurnDetails(
            readModelIdForThread(threadId),
            selectedReasoningEffort.value,
            selectedMode,
          ),
        },
      )
      setTurnErrorForThread(threadId, null)
      setThreadInProgress(threadId, true)
      const capturedThreadId = threadId
      const capturedCwd = targetCwd || null
      const capturedPrompt = nextText
      void startTurnForThread(threadId, nextText, imageUrls, skills, fileAttachments, selectedMode, true, undefined, settings)
        .catch((unknownError) => {
          shouldAutoScrollOnNextAgentEvent = false
          setThreadInProgress(threadId, false)
          setTurnActivityForThread(threadId, null)
          const errorMessage = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
          setTurnErrorForThread(threadId, errorMessage)
          error.value = errorMessage
          scheduleTurnRetry(threadId, errorMessage)
        })
        .finally(() => {
          isSendingMessage.value = false
        })
      void requestThreadTitleGeneration(capturedThreadId, capturedPrompt, capturedCwd)
      return threadId
    } catch (unknownError) {
      shouldAutoScrollOnNextAgentEvent = false
      if (threadId) {
        setThreadInProgress(threadId, false)
        setTurnActivityForThread(threadId, null)
      }
      const errorMessage = unknownError instanceof Error ? unknownError.message : 'Unknown application error'
      if (threadId) {
        setTurnErrorForThread(threadId, errorMessage)
        scheduleTurnRetry(threadId, errorMessage)
      }
      error.value = errorMessage
      isSendingMessage.value = false
      throw unknownError
    }
  }

  async function startTurnForThread(
    threadId: string,
    nextText: string,
    imageUrls: string[] = [],
    skills: Array<{ name: string; path: string }> = [],
    fileAttachments: FileAttachment[] = [],
    collaborationModeOverride?: CollaborationModeKind,
    allowQueueOnWriterConflict = false,
    retryAttempt?: number,
    settings = readSettings(threadId),
  ): Promise<void> {
    const { model, effort, serviceTier } = settings
    const collaborationMode = collaborationModeOverride === 'plan' ? 'plan' : collaborationModeOverride === 'default'
      ? 'default'
      : selectedCollaborationMode.value
    const normalizedText = nextText.trim()
    const normalizedImageUrls = [...imageUrls]
    if (
      normalizedImageUrls.length === 0
      && modelCapabilities.value[model]?.images !== false
      && shouldReuseAttachedImageFromPrompt(normalizedText)
    ) {
      const latestAttachedImageUrl = findLatestUserLocalImageUrl(threadId)
      if (latestAttachedImageUrl) {
        normalizedImageUrls.push(latestAttachedImageUrl)
      }
    }
    const normalizedSkills = skills.map((skill) => ({ name: skill.name, path: skill.path }))
    const normalizedFileAttachments = fileAttachments.map((file) => ({ ...file }))

    setPendingTurnRequest(threadId, {
      text: normalizedText,
      imageUrls: [...normalizedImageUrls],
      skills: normalizedSkills,
      fileAttachments: normalizedFileAttachments,
      model, effort, serviceTier,
      collaborationMode,
      retryAttempt,
    })

    try {
      if (resumedThreadById.value[threadId] !== true) {
        const resumedThread = await resumeThread(threadId)
        if (resumedThread.modelProvider) {
          setThreadModelProviderId(threadId, resumedThread.modelProvider)
        }
        resumedThreadById.value = {
          ...resumedThreadById.value,
          [threadId]: true,
        }
      }
      const startedTurnId = await startThreadTurn(
        threadId, nextText, normalizedImageUrls, model || undefined, effort || undefined,
        skills.length > 0 ? skills : undefined, fileAttachments, collaborationMode, serviceTier,
      )

      if (startedTurnId) {
        activeTurnIdByThreadId.value = {
          ...activeTurnIdByThreadId.value,
          [threadId]: startedTurnId,
        }
        maybeUnblockInterruptForActiveTurn(threadId, startedTurnId)
      }

      pendingThreadMessageRefresh.add(threadId)
      await syncFromNotifications()
      scheduleDelayedTurnSync(threadId)
    } catch (unknownError) {
      if (allowQueueOnWriterConflict && isActiveThreadWriterConflict(unknownError)) {
        if (await queuePendingTurnAfterWriterConflict(threadId)) return
      }
      throw unknownError
    }
  }

  async function processQueuedMessages(threadId: string): Promise<void> {
    const normalizedThreadId = threadId.trim()
    if (!normalizedThreadId) return
    if (queueProcessingByThreadId.value[normalizedThreadId] === true) return
    const readVersion = queueMutationVersionByThreadId.get(normalizedThreadId) ?? 0
    queueProcessingByThreadId.value = {
      ...queueProcessingByThreadId.value,
      [normalizedThreadId]: true,
    }
    try {
      const serverState = await getThreadQueueState()
      // If a local queue mutation completed while this request was in flight,
      // its response is no longer safe to apply.  The mutation response (or a
      // later refresh) is authoritative for that newer generation.
      if ((queueMutationVersionByThreadId.get(normalizedThreadId) ?? 0) !== readVersion) return
      const serverQueue = serverState[normalizedThreadId] ?? []
      const currentState = queuedMessagesByThreadId.value
      queuedMessagesByThreadId.value = serverQueue.length > 0
        ? { ...currentState, [normalizedThreadId]: serverQueue }
        : omitKey(currentState, normalizedThreadId)
      updateTaskQueueSnapshot(normalizedThreadId, serverQueue)
    } catch {
      // Backend queue state is optional during transient bridge failures.
    } finally {
      queueProcessingByThreadId.value = omitKey(queueProcessingByThreadId.value, normalizedThreadId)
    }
  }

  function nextQueueMutationVersion(threadId: string): number {
    const normalizedThreadId = threadId.trim()
    const next = (queueMutationVersionByThreadId.get(normalizedThreadId) ?? 0) + 1
    queueMutationVersionByThreadId.set(normalizedThreadId, next)
    return next
  }

  function scheduleQueueStateRefresh(threadId: string): void {
    void processQueuedMessages(threadId)
    if (typeof window === 'undefined') return
    window.setTimeout(() => {
      void processQueuedMessages(threadId)
    }, 650)
  }

  async function interruptSelectedThreadTurn(): Promise<void> {
    const threadId = selectedThreadId.value
    if (!threadId) return
    if (!isTaskActiveForThread(threadId)) return
    if (interruptBlockedUntilPersistedByThreadId.value[threadId] === true) return
    let turnId = activeTurnIdByThreadId.value[threadId]
    if (!turnId) {
      // Prefer the bridge's shared live snapshot: a desktop writer can have
      // an active turn that is not present in this app-server's projection.
      try {
        turnId = (await getThreadLiveState(threadId)).activeTurnId
      } catch {
        turnId = ''
      }
      if (!turnId) {
        const detail = await getThreadDetail(threadId)
        turnId = detail.activeTurnId
      }
      if (turnId) {
        activeTurnIdByThreadId.value = {
          ...activeTurnIdByThreadId.value,
          [threadId]: turnId,
        }
      }
    }
    if (!turnId) {
      throw new Error('Could not determine active turn id for interrupt')
    }

    isInterruptingTurn.value = true
    error.value = ''
    try {
      await interruptThreadTurn(threadId, turnId)
      updateTaskSnapshot({
        threadId,
        notification: {
          method: 'turn/interrupt',
          params: { threadId, turnId },
          atIso: new Date().toISOString(),
        },
      })
      setThreadInProgress(threadId, false)
      setTurnActivityForThread(threadId, null)
      setTurnErrorForThread(threadId, null)
      if (activeTurnIdByThreadId.value[threadId]) {
        activeTurnIdByThreadId.value = omitKey(activeTurnIdByThreadId.value, threadId)
      }
      pendingThreadMessageRefresh.add(threadId)
      pendingThreadsRefresh = true
      await syncFromNotifications()
    } catch (unknownError) {
      const errorMessage = unknownError instanceof Error ? unknownError.message : 'Failed to interrupt active turn'
      setTurnErrorForThread(threadId, errorMessage)
      error.value = errorMessage
    } finally {
      isInterruptingTurn.value = false
    }
  }

  /** Public task-center stop operation; always maps to turn/interrupt. */
  async function interruptTask(): Promise<void> {
    await interruptSelectedThreadTurn()
  }

  async function rollbackSelectedThread(turnId: string): Promise<void> {
    const threadId = selectedThreadId.value
    if (!threadId) return
    if (isRollingBack.value) return
    if (!turnId.trim()) return

    const persisted = persistedMessagesByThreadId.value[threadId] ?? []
    const matchedMessage = persisted.find((message) => message.turnId === turnId)
    if (!matchedMessage) return

    isRollingBack.value = true
    error.value = ''
    try {
      const threadCwd = selectedThread.value?.cwd?.trim() ?? ''
      if (threadCwd) {
        await revertThreadFileChanges(threadId, turnId, threadCwd)
      }
      const nextMessages = await rollbackThread(threadId, turnId)
      setPersistedMessagesForThread(threadId, nextMessages)
      setLiveAgentMessagesForThread(threadId, [])
      clearLiveReasoningForThread(threadId)
      if (liveCommandsByThreadId.value[threadId]) {
        liveCommandsByThreadId.value = omitKey(liveCommandsByThreadId.value, threadId)
      }
      setTurnSummaryForThread(threadId, null)
      setTurnActivityForThread(threadId, null)
      setTurnErrorForThread(threadId, null)
      pendingThreadsRefresh = true
      await syncFromNotifications()
    } catch (unknownError) {
      error.value = unknownError instanceof Error ? unknownError.message : 'Failed to rollback thread'
    } finally {
      isRollingBack.value = false
    }
  }

  let renameProjectTimer: ReturnType<typeof setTimeout> | null = null

  async function persistProjectLabelToGlobalState(projectName: string, displayName: string): Promise<void> {
    try {
      const rootsState = await getWorkspaceRootsState()
      const nextLabels = { ...rootsState.labels }
      let changed = false
      for (const rootPath of rootsState.order) {
        if (!matchesWorkspaceRootProject(rootPath, projectName)) continue
        const trimmed = displayName.trim()
        if (trimmed.length === 0) {
          if (nextLabels[rootPath] !== undefined) {
            delete nextLabels[rootPath]
            changed = true
          }
        } else if (nextLabels[rootPath] !== trimmed) {
          nextLabels[rootPath] = trimmed
          changed = true
        }
      }
      if (changed) {
        await setWorkspaceRootsState({
          order: rootsState.order,
          labels: nextLabels,
          active: rootsState.active,
          projectOrder: rootsState.projectOrder,
        })
      }
    } catch {
      // Keep localStorage-only rename when global state is unavailable.
    }
  }

  function renameProject(projectName: string, displayName: string): void {
    if (projectName.length === 0) return

    const currentValue = projectDisplayNameById.value[projectName] ?? ''
    if (currentValue === displayName) return

    projectDisplayNameById.value = {
      ...projectDisplayNameById.value,
      [projectName]: displayName,
    }
    saveProjectDisplayNames(projectDisplayNameById.value)

    if (renameProjectTimer !== null) clearTimeout(renameProjectTimer)
    renameProjectTimer = setTimeout(() => {
      renameProjectTimer = null
      void persistProjectLabelToGlobalState(projectName, displayName)
    }, 500)
  }

  async function removeProject(projectName: string): Promise<void> {
    if (projectName.length === 0) return

    const nextProjectOrder = projectOrder.value.filter((name) => name !== projectName)
    if (!areStringArraysEqual(projectOrder.value, nextProjectOrder)) {
      projectOrder.value = nextProjectOrder
      saveProjectOrder(projectOrder.value)
    }

    sourceGroups.value = sourceGroups.value.filter((group) => group.projectName !== projectName)

    if (projectDisplayNameById.value[projectName] !== undefined) {
      const nextDisplayNames = { ...projectDisplayNameById.value }
      delete nextDisplayNames[projectName]
      projectDisplayNameById.value = nextDisplayNames
      saveProjectDisplayNames(nextDisplayNames)
    }

    applyThreadFlags()

    const flatThreads = flattenThreads(projectGroups.value)
    pruneThreadScopedState(flatThreads)

    const currentExists = flatThreads.some((thread) => thread.id === selectedThreadId.value)
    if (!currentExists) {
      setSelectedThreadId(flatThreads[0]?.id ?? '')
    }

    const removedRootPaths = new Set<string>()
    try {
      const rootsState = await getWorkspaceRootsState()
      collectWorkspaceRootPathsForProjectRemoval(rootsState, projectName).forEach((rootPath) => {
        removedRootPaths.add(rootPath)
      })
    } catch {
      // Keep local-only removal when global state is unavailable.
    }

    if (removedRootPaths.size > 0) {
      try {
        const rootsState = await getWorkspaceRootsState()
        const nextOrder = rootsState.order.filter((rootPath) => !removedRootPaths.has(rootPath))
        const nextActive = rootsState.active.filter((rootPath) => !removedRootPaths.has(rootPath))
        const fallbackActive = nextActive.length === 0 && nextOrder.length > 0
          ? [nextOrder[0]]
          : nextActive
        await setWorkspaceRootsState({
          order: nextOrder,
          labels: omitKeys(rootsState.labels, removedRootPaths),
          active: fallbackActive,
          projectOrder: rootsState.projectOrder.filter((item) => item !== projectName && !removedRootPaths.has(item)),
        })
        return
      } catch {
        // Fall back to order-only persistence if direct removal fails.
      }
    }

    await persistProjectOrderToWorkspaceRoots()
  }

  function reorderProject(projectName: string, toIndex: number): void {
    if (projectName.length === 0) return
    if (sourceGroups.value.length === 0) return

    const visibleOrder = sourceGroups.value.map((group) => group.projectName)
    const fromIndex = visibleOrder.indexOf(projectName)
    if (fromIndex === -1) return

    const clampedToIndex = Math.max(0, Math.min(toIndex, visibleOrder.length - 1))
    const reorderedVisibleOrder = reorderStringArray(visibleOrder, fromIndex, clampedToIndex)
    if (reorderedVisibleOrder === visibleOrder) return

    const normalizedProjectOrder = mergeProjectOrder(reorderedVisibleOrder, sourceGroups.value)
    projectOrder.value = normalizedProjectOrder
    saveProjectOrder(projectOrder.value)

    const orderedGroups = orderGroupsByProjectOrder(sourceGroups.value, projectOrder.value)
    sourceGroups.value = mergeThreadGroups(sourceGroups.value, orderedGroups)
    applyThreadFlags()
    void persistProjectOrderToWorkspaceRoots()
  }

  function pinProjectToTop(projectName: string): void {
    const normalizedName = projectName.trim()
    if (!normalizedName) return
    const nextOrder = [normalizedName, ...projectOrder.value.filter((name) => name !== normalizedName)]
    if (areStringArraysEqual(projectOrder.value, nextOrder)) return
    projectOrder.value = nextOrder
    saveProjectOrder(projectOrder.value)

    const orderedGroups = orderGroupsByProjectOrder(sourceGroups.value, projectOrder.value)
    sourceGroups.value = mergeThreadGroups(sourceGroups.value, orderedGroups)
    applyThreadFlags()
    void persistProjectOrderToWorkspaceRoots()
  }

  async function persistProjectOrderToWorkspaceRoots(): Promise<void> {
    try {
      const rootsState = await getWorkspaceRootsState()
      const nextState = buildWorkspaceRootsProjectOrderState(rootsState, projectOrder.value, sourceGroups.value)

      await setWorkspaceRootsState({
        order: nextState.order,
        labels: rootsState.labels,
        active: nextState.active,
        projectOrder: nextState.projectOrder,
      })
    } catch {
      // Keep local project order when global state persistence is unavailable.
    }
  }

  async function syncThreadStatus(): Promise<void> {
    if (isPolling.value) return
    isPolling.value = true

    const threadIdBeforeRefresh = selectedThreadId.value.trim()
    const previousThread = threadIdBeforeRefresh
      ? flattenThreads(sourceGroups.value).find((thread) => thread.id === threadIdBeforeRefresh)
      : undefined
    const previousSnapshot: ThreadStatusSnapshot | null = threadIdBeforeRefresh
      ? (() => {
        const observed = lastObservedThreadStatusById.get(threadIdBeforeRefresh)
        return {
          inProgress: Boolean(
            observed?.inProgress
            // A queued message is active in the task center, but no Codex
            // turn is running yet.  Treating queued as an active session
            // makes every status poll look like an active→idle transition
            // and needlessly forces a full message read.
            || isSessionActiveForThread(threadIdBeforeRefresh)
            || previousThread?.inProgress === true,
          ),
          revision: observed?.revision || previousThread?.sessionRevision?.trim() || '',
        }
      })()
      : null

    try {
      // Notifications are scoped to this codexapp process.  A desktop Codex
      // client may be writing the same session from another process, so force
      // a lightweight list refresh to observe the session-file activity
      // marker merged by the server.
      await loadThreads({ force: true })

      if (!selectedThreadId.value) return

      const threadId = selectedThreadId.value
      if (Date.now() - lastQueueStateRefreshAt >= THREAD_STATUS_POLL_INTERVAL_MS) {
        try {
          const queueState = await getThreadQueueState()
          lastQueueStateRefreshAt = Date.now()
          updateTaskQueueSnapshot(threadId, queueState[threadId] ?? [])
        } catch {
          // Queue state is optional; preserve the last known snapshot.
        }
      }
      // Selection can change while the forced list request is in flight.  Do
      // not apply the prior thread's transition to the newly selected one.
      const sameSelectedThread = threadId === threadIdBeforeRefresh
      const currentThread = flattenThreads(sourceGroups.value).find((thread) => thread.id === threadId)
      const currentVersion = currentThreadVersion(threadId)
      const loadedVersion = loadedVersionByThreadId.value[threadId] ?? ''
      // `applyThreadFlags` intentionally keeps the local active bit until a
      // final snapshot has been consumed, so an incoming idle row can still
      // render as active during that read.  The activity map is populated
      // from the same server response before flags are applied and is the
      // authoritative value for transition detection here.
      const observedSessionActivity = sessionActivityByThreadId.get(threadId)
      const currentSessionRevision = observedSessionActivity?.revision
        || currentThread?.sessionRevision?.trim()
        || ''
      const loadedSessionRevision = loadedSessionRevisionByThreadId.value[threadId] ?? ''
      const hasVersionChange = currentVersion.length > 0 && currentVersion !== loadedVersion
      const hasSessionRevisionChange = Boolean(
        currentSessionRevision && currentSessionRevision !== loadedSessionRevision,
      )
      // When the row is present, its status is the server's latest
      // observation and must be used for transition detection even if the
      // local map still carries an optimistic active bit.  Fall back to the
      // map only while a newly-created local thread is absent from the list.
      const isInProgress = observedSessionActivity
        ? observedSessionActivity.inProgress
        : currentThread
          // A legacy bridge does not provide a shared session marker.  Its
          // explicit row status is still the freshest cross-client signal;
          // using a locally cached task snapshot here would keep a completed
          // task spinning forever after another client finished it.
          ? currentThread.inProgress === true
          : isTaskActiveForThread(threadId)

      const currentSnapshot: ThreadStatusSnapshot = {
        inProgress: isInProgress,
        revision: currentSessionRevision,
      }
      const previousForThread = sameSelectedThread ? previousSnapshot : null
      const becameIdle = Boolean(previousForThread?.inProgress && !currentSnapshot.inProgress)
      const shouldRetryLiveState = liveStateRetryByThreadId.has(threadId)

      // While a thread is active, websocket events (when available) provide
      // incremental content.  Polling only hydrates an unloaded thread; it
      // performs a forced live read when a status/list version settles or its
      // session revision changes.  This avoids rereading full turns every
      // interval while keeping cross-process projections authoritative.
      const shouldForceRefresh = becameIdle || hasVersionChange || hasSessionRevisionChange || shouldRetryLiveState
      // A thread-list version change can be caused by a writer in another
      // Codex process.  Its ordinary app-server projection may still be
      // behind the session file, so all forced refreshes use the read-only
      // live path.
      const shouldPreferLiveState = becameIdle || hasVersionChange || hasSessionRevisionChange || shouldRetryLiveState
      const shouldLoadMessages =
        shouldForceRefresh || (isInProgress && loadedMessagesByThreadId.value[threadId] !== true)

      if (shouldLoadMessages) {
        await loadMessages(threadId, {
          silent: true,
          force: shouldForceRefresh,
          preferLiveState: shouldPreferLiveState,
        })
      }
      // Record the observation only after a requested hydration succeeds.  If
      // a transient read fails during active→idle, retaining the prior active
      // snapshot causes the next poll to retry the authoritative live read.
      lastObservedThreadStatusById.set(threadId, currentSnapshot)
    } catch {
      // ignore poll failures and keep last known state
    } finally {
      isPolling.value = false
    }
  }

  async function syncFromNotifications(): Promise<void> {
    if (isPolling.value) {
      if (typeof window !== 'undefined' && eventSyncTimer === null) {
        eventSyncTimer = window.setTimeout(() => {
          eventSyncTimer = null
          void syncFromNotifications()
        }, EVENT_SYNC_DEBOUNCE_MS)
      }
      return
    }

    isPolling.value = true

    const shouldRefreshThreads = pendingThreadsRefresh
    const shouldForceThreadRefresh = pendingThreadsRefreshForce
    const threadIdsToRefresh = new Set(pendingThreadMessageRefresh)
    pendingThreadsRefresh = false
    pendingThreadsRefreshForce = false
    pendingThreadMessageRefresh.clear()

    try {
      if (shouldRefreshThreads) {
        await loadThreads({ force: shouldForceThreadRefresh })
      }

      const activeThreadId = selectedThreadId.value
      if (!activeThreadId) return

      const isActiveDirty = threadIdsToRefresh.has(activeThreadId)
      const isInProgress = isTaskActiveForThread(activeThreadId)
      const currentVersion = currentThreadVersion(activeThreadId)
      const loadedVersion = loadedVersionByThreadId.value[activeThreadId] ?? ''
      const hasVersionChange = currentVersion.length > 0 && currentVersion !== loadedVersion

      const shouldRefreshActiveThread =
        hasVersionChange ||
        isActiveDirty ||
        (isInProgress && loadedMessagesByThreadId.value[activeThreadId] !== true) ||
        (shouldRefreshThreads && loadedMessagesByThreadId.value[activeThreadId] !== true)

      if (shouldRefreshActiveThread) {
        // Event-driven refreshes commonly arrive before app-server's
        // materialized `thread/read` projection catches up (especially after
        // a desktop-owned turn completes).  Use the bridge's read-only live
        // projection so a stale RPC snapshot cannot roll the conversation
        // back to an older set of turns.
        await loadMessages(activeThreadId, {
          silent: true,
          force: true,
          preferLiveState: true,
        })
      }
    } catch {
      // Keep UI stable on transient event sync failures.
    } finally {
      isPolling.value = false

      if (
        (pendingThreadsRefresh || pendingThreadMessageRefresh.size > 0) &&
        typeof window !== 'undefined' &&
        eventSyncTimer === null
      ) {
        eventSyncTimer = window.setTimeout(() => {
          eventSyncTimer = null
          void syncFromNotifications()
        }, EVENT_SYNC_DEBOUNCE_MS)
      }
    }
  }

  async function recoverBridgeState(): Promise<void> {
    void threadReview.refresh()
    await loadPendingServerRequestsFromBridge()
    if (selectedThreadId.value) {
      void loadThreadGoal(selectedThreadId.value, { force: true })
    }
    pendingThreadsRefresh = !hasLoadedThreads.value
    if (selectedThreadId.value) {
      // A reconnect/gap means notifications may have been missed even when
      // the thread was already loaded, so force a read-only snapshot refresh.
      pendingThreadMessageRefresh.add(selectedThreadId.value)
    }
    await syncFromNotifications()
  }

  function startPolling(): void {
    if (typeof window === 'undefined') return

    if (stopNotificationStream) return
    void loadPendingServerRequestsFromBridge()
    stopNotificationStream = subscribeCodexNotifications((notification) => {
      if (notification.method === 'ready') {
        const readyParams = asRecord(notification.params)
        const readyEpoch = typeof readyParams?.streamEpoch === 'string' ? readyParams.streamEpoch : ''
        const readySeq = typeof readyParams?.latestSeq === 'number' && Number.isFinite(readyParams.latestSeq)
          ? Math.floor(readyParams.latestSeq)
          : 0
        // A restarted bridge numbers events from zero again. Only compare
        // sequence numbers within one epoch, including the ready handshake.
        if (readyEpoch && readyEpoch !== lastStreamEpoch) {
          lastStreamEpoch = readyEpoch
          lastStreamSeq = 0
        }
        if (readySeq > lastStreamSeq) lastStreamSeq = readySeq
        clearAllTransientTurnErrors()
        void recoverBridgeState()
        return
      }

      if (typeof notification.seq === 'number' && Number.isFinite(notification.seq)) {
        const nextSeq = Math.floor(notification.seq)
        const nextEpoch = notification.streamEpoch ?? ''
        const epochChanged = Boolean(nextEpoch && lastStreamEpoch && nextEpoch !== lastStreamEpoch)
        const sequenceGap = !epochChanged && lastStreamSeq > 0 && nextSeq > lastStreamSeq + 1
        if (epochChanged || sequenceGap) {
          lastStreamEpoch = nextEpoch || lastStreamEpoch
          lastStreamSeq = nextSeq
          void recoverBridgeState()
          return
        }
        if (nextEpoch) lastStreamEpoch = nextEpoch
        if (nextSeq <= lastStreamSeq) return
        lastStreamSeq = nextSeq
      }
      threadReview.observe(notification)
      applyRealtimeUpdates(notification)
      queueEventDrivenSync(notification)
    })

    if (threadStatusPollTimer === null && typeof window.setInterval === 'function') {
      threadStatusPollTimer = window.setInterval(() => {
        void syncThreadStatus()
      }, THREAD_STATUS_POLL_INTERVAL_MS)
    }
    void syncThreadStatus()
  }

  async function loadPendingServerRequestsFromBridge(): Promise<void> {
    const refreshSequence = ++pendingServerRequestRefreshSequence
    const mutationVersion = pendingServerRequestMutationVersion
    try {
      const rows = await getPendingServerRequests()
      // A request event/resolution or a newer reconnect read won while this
      // request was in flight.  Its response is no longer authoritative.
      if (
        refreshSequence !== pendingServerRequestRefreshSequence
        || mutationVersion !== pendingServerRequestMutationVersion
      ) return
      const normalizedRequests = rows
        .map((row) => normalizeServerRequest(row))
        .filter((request): request is UiServerRequest => request !== null)
      replacePendingServerRequests(normalizedRequests)
    } catch {
      // Keep UI usable when pending request endpoint is temporarily unavailable.
    }
  }

  async function respondToPendingServerRequest(reply: UiServerRequestReply): Promise<boolean> {
    try {
      const pending = selectedThreadServerRequests.value.find(request => request.id === reply.id)
      const requestKey = reply.requestKey ?? pending?.requestKey
      await replyToServerRequest(reply.id, {
        ...(requestKey ? { requestKey } : {}),
        result: reply.result,
        error: reply.error,
      })
      removePendingServerRequestById(reply.id, requestKey)
      return true
    } catch (unknownError) {
      if (unknownError instanceof CodexApiError && unknownError.status === 409) {
        removePendingServerRequestById(reply.id, reply.requestKey)
        await loadPendingServerRequestsFromBridge()
        return false
      }
      error.value = unknownError instanceof Error ? unknownError.message : 'Failed to reply to server request'
      return false
    }
  }

  function stopPolling(): void {
    if (stopNotificationStream) {
      stopNotificationStream()
      stopNotificationStream = null
    }
    if (
      threadStatusPollTimer !== null
      && typeof window !== 'undefined'
      && typeof window.clearInterval === 'function'
    ) {
      window.clearInterval(threadStatusPollTimer)
      threadStatusPollTimer = null
    }
    if (typeof window === 'undefined' || typeof window.clearInterval !== 'function') {
      threadStatusPollTimer = null
    }

    pendingThreadsRefresh = false
    pendingThreadMessageRefresh.clear()
    pendingTurnStartsById.clear()
    lastObservedThreadStatusById.clear()
    sessionActivityByThreadId.clear()
    pendingServerRequestRefreshSequence += 1
    pendingServerRequestMutationVersion += 1
    pendingServerRequestsByThreadId.value = {}
    if (eventSyncTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(eventSyncTimer)
      eventSyncTimer = null
    }
    if (rateLimitRefreshTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(rateLimitRefreshTimer)
      rateLimitRefreshTimer = null
    }
    if (threadListBackgroundTimer !== null && typeof window !== 'undefined') {
      window.clearTimeout(threadListBackgroundTimer)
      threadListBackgroundTimer = null
    }
    if (typeof window !== 'undefined') {
      for (const timerId of delayedTurnSyncTimerByThreadId.values()) {
        window.clearTimeout(timerId)
      }
    }
    delayedTurnSyncTimerByThreadId.clear()
    for (const timer of turnRetryTimerByThreadId.values()) clearTimeout(timer)
    turnRetryTimerByThreadId.clear()
    turnRetryByThreadId.value = {}
    if (turnRetryTicker !== null) {
      clearInterval(turnRetryTicker)
      turnRetryTicker = null
    }
    activeReasoningItemId = ''
    shouldAutoScrollOnNextAgentEvent = false
    persistedMessagesByThreadId.value = {}
    androidCacheRestoreAttemptedByThreadId.clear()
    androidCacheNeedsHydrationByThreadId.clear()
    for (const timer of androidCacheWriteTimerByThreadId.values()) clearTimeout(timer)
    androidCacheWriteTimerByThreadId.clear()
    livePlanMessagesByThreadId.value = {}
    liveAgentMessagesByThreadId.value = {}
    liveReasoningTextByThreadId.value = {}
    liveCommandsByThreadId.value = {}
    liveFileChangeMessagesByThreadId.value = {}
    // Keep in-flight guards until their RPC settles; restarting observation
    // must not allow a second request for the same target.
    forkStatusByKey.value = Object.fromEntries(Object.entries(forkStatusByKey.value).filter(([, status]) => status.state === 'creating'))
    taskSnapshotsByThreadId.value = {}
    threadGoalByThreadId.value = {}
    threadGoalLoadingByThreadId.value = {}
    threadGoalErrorByThreadId.value = {}
    threadGoalMutationVersionByThreadId.clear()
    lastThreadGoalLoadAtByThreadId.clear()
    threadGoalLoadPromiseByThreadId.clear()
    isThreadGoalSupported.value = true
    turnIndexByTurnIdByThreadId.value = {}
    turnActivityByThreadId.value = {}
    turnSummaryByThreadId.value = {}
    turnErrorByThreadId.value = {}
    activeTurnIdByThreadId.value = {}
    interruptBlockedUntilPersistedByThreadId.value = {}
    threadListedByServerById.value = {}
    persistedUserMessageByThreadId.value = {}
    // The queue is shared across browser clients and persisted in the bridge.
    // Stopping polling (account refresh, reconnect, or component unmount)
    // must not turn this client's temporary empty memory into a destructive
    // whole-state PUT that erases work submitted by another client.
    queueProcessingByThreadId.value = {}
    queueMutationVersionByThreadId.clear()
    hasLoadedPersistedQueueState = false
    lastQueueStateRefreshAt = 0
    codexRateLimit.value = null
    threadTokenUsageByThreadId.value = {}
  }

  const selectedThreadQueuedMessages = computed<QueuedMessage[]>(() => {
    const threadId = selectedThreadId.value
    if (!threadId) return []
    return queuedMessagesByThreadId.value[threadId] ?? []
  })

  async function removeQueuedMessage(messageId: string): Promise<void> {
    const threadId = selectedThreadId.value
    if (!threadId) return
    const queue = queuedMessagesByThreadId.value[threadId]
    if (!queue) return
    const next = queue.filter((m) => m.id !== messageId)
    const mutationVersion = nextQueueMutationVersion(threadId)
    queuedMessagesByThreadId.value = next.length > 0
      ? { ...queuedMessagesByThreadId.value, [threadId]: next }
      : omitKey(queuedMessagesByThreadId.value, threadId)
    updateTaskQueueSnapshot(threadId, next)
    try {
      const serverQueue = await removeQueuedThreadMessage(threadId, messageId)
      if ((queueMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion) {
        queuedMessagesByThreadId.value = serverQueue.length > 0
          ? { ...queuedMessagesByThreadId.value, [threadId]: serverQueue }
          : omitKey(queuedMessagesByThreadId.value, threadId)
        updateTaskQueueSnapshot(threadId, serverQueue)
      } else {
        void processQueuedMessages(threadId)
      }
    } catch {
      // Reconcile with the server rather than writing a stale whole-state
      // snapshot over another browser's queue mutation.
      await processQueuedMessages(threadId)
    }
  }

  async function reorderQueuedMessage(draggedId: string, targetId: string): Promise<void> {
    const threadId = selectedThreadId.value
    if (!threadId) return
    const queue = queuedMessagesByThreadId.value[threadId]
    if (!queue) return

    const fromIndex = queue.findIndex((m) => m.id === draggedId)
    const toIndex = queue.findIndex((m) => m.id === targetId)
    if (fromIndex < 0 || toIndex < 0 || fromIndex === toIndex) return

    const next = [...queue]
    const [moved] = next.splice(fromIndex, 1)
    next.splice(toIndex, 0, moved)
    const mutationVersion = nextQueueMutationVersion(threadId)
    queuedMessagesByThreadId.value = {
      ...queuedMessagesByThreadId.value,
      [threadId]: next,
    }
    updateTaskQueueSnapshot(threadId, next)
    try {
      const serverQueue = await reorderQueuedThreadMessage(threadId, draggedId, targetId)
      if ((queueMutationVersionByThreadId.get(threadId) ?? 0) === mutationVersion) {
        queuedMessagesByThreadId.value = serverQueue.length > 0
          ? { ...queuedMessagesByThreadId.value, [threadId]: serverQueue }
          : omitKey(queuedMessagesByThreadId.value, threadId)
        updateTaskQueueSnapshot(threadId, serverQueue)
      } else {
        void processQueuedMessages(threadId)
      }
    } catch {
      await processQueuedMessages(threadId)
    }
  }

  async function steerQueuedMessage(messageId: string): Promise<void> {
    const threadId = selectedThreadId.value
    if (!threadId) return
    const queue = queuedMessagesByThreadId.value[threadId]
    if (!queue) return
    const msg = queue.find((m) => m.id === messageId)
    if (!msg) return
    await removeQueuedMessage(messageId)
    setSelectedCollaborationMode(msg.collaborationMode)
    void sendMessageToSelectedThread(msg.text, msg.imageUrls, msg.skills, 'steer', msg.fileAttachments)
  }

  function primeSelectedThread(threadId: string, options: { persist?: boolean } = {}): void {
    setSelectedThreadId(threadId, options)
  }

  return {
    projectGroups,
    projectDisplayNameById,
    selectedThread,
    selectedThreadTokenUsage,
    selectedThreadTerminalOpen,
    isSelectedThreadInterruptPending,
    selectedThreadServerRequests,
    selectedTaskSnapshot,
    persistentTasks,
    updateSelectedGoalBudget,
    threadReview,
    selectedThreadGoal,
    isSelectedThreadGoalLoading,
    selectedThreadGoalError,
    isThreadGoalSupported,
    taskSnapshotsByThreadId,
    selectedLiveOverlay,
    selectedTurnRetryState,
    codexQuota,
    selectedThreadId,
    selectedForkStatusByTurnId,
    availableCollaborationModes,
    availableModelIds,
    modelCapabilities,
    modelIdsByProvider,
    readProviderIdForThread,
    readSettings,
    speedMode,
    speedStatusForThread,
    selectedCollaborationMode,
    selectedModelId,
    selectedReasoningEffort,
    selectedSpeedMode,
    codexCliMissingError,
    installedSkills,
    accountRateLimitSnapshots,
    messages,
    hasMoreOlderMessages,
    deferAutoLoadPersistedAbove,
    isLoadingThreads,
    isThreadListFullyLoaded,
    isLoadingMessages,
    isLoadingOlderMessages,
    isSendingMessage,
    isInterruptingTurn,
    isUpdatingSpeedMode,
    isRollingBack,

    error,
    refreshAll,
    refreshSkills,
    selectThread,
    loadMessages,
    loadOlderMessages,
    ensureThreadMessagesLoaded,
    setThreadTerminalOpen,
    toggleSelectedThreadTerminal,
    archiveThreadById,
    renameThreadById,
    forkThreadById,
    forkThreadFromTurn,
    rollbackSelectedThread,
    loadThreadGoal,
    updateSelectedThreadGoal,
    setSelectedThreadGoalStatus,
    toggleSelectedThreadGoalStatus,
    clearSelectedThreadGoal,

    sendMessageToSelectedThread,
    sendTaskMessage,
    steerTaskMessage,
    sendMessageToNewThread,
    interruptSelectedThreadTurn,
    interruptTask,
    retrySelectedThreadNow,
    selectedThreadQueuedMessages,
    removeQueuedMessage,
    reorderQueuedMessage,
    steerQueuedMessage,
    setSelectedCollaborationMode,
    readModelIdForThread,
    setSelectedModelIdForThread,
    setSelectedModelId,

    setSelectedReasoningEffort,
    updateSelectedSpeedMode,
    respondToPendingServerRequest,
    renameProject,
    removeProject,
    reorderProject,
    pinProjectToTop,
    startPolling,
    stopPolling,
    syncThreadStatus,
    primeSelectedThread,
  }
}
