<template>
  <div class="agent-project-path">{{ view?.title || '远程对话' }} · {{ status }}{{ host.role === 'view' ? ' · 只读' : '' }}</div>
  <div v-if="error" class="agent-notice" role="alert">{{ error }}</div>
  <ThreadConversation :messages="rendered" :pending-requests="[]" :live-overlay="null" :is-loading="!view && !cached.length"
    :active-thread-id="threadKey(host,id)" cwd="" :codex-actions="false" remote-host
    :has-more-persisted-above="more" :is-loading-persisted-above="loading" :load-earlier-messages="loadEarlier" />
  <div class="agent-composer-area">
    <details v-if="queue.length" class="hub-queue">
      <summary>Windows 队列 · {{ queue.length }}</summary>
      <p v-for="item in queue" :key="item.id">{{ item.text }}</p>
    </details>
    <div v-if="question" class="hub-request">
      <ThreadQuestionCard v-if="canReply && question.method === 'item/tool/requestUserInput'"
        :key="question.requestKey" :request="question" :request-count="view?.requests?.length || 1" :answer="answer" />
      <template v-else-if="canReply">
        <strong>{{ host.name }} · {{ question.method }}</strong>
        <pre>{{ approvalText }}</pre>
        <button type="button" :disabled="busy || !allows('decline')" @click="decide('decline')">拒绝</button>
        <button type="button" :disabled="busy || !allows('accept')" @click="decide('accept')">同意此请求</button>
      </template>
      <p v-else>这台电脑有待处理的请求，请在 Windows Desktop 上确认。</p>
    </div>
    <div v-if="host.role !== 'view'" class="agent-composer">
      <small v-if="requiresStandard" role="alert">{{ host.role === 'full' ? '首条消息暂未开放，请先点击「设为标准」。' : '请先在 Windows 将此对话设为标准速度，再刷新连接。' }}</small>
      <textarea v-model="draft" :disabled="!connected || busy" :placeholder="'向 ' + host.name + ' 发送消息…'"
        aria-label="远程消息" @keydown.ctrl.enter.prevent="send(defaultIntent)" />
      <small v-if="host.protocol === 'ordinary' && running">普通版引导和停止作用于 Windows 收到请求时的当前任务。</small>
      <div class="agent-composer-controls">
        <WindowsModelPicker v-if="host.protocol === 'ordinary' && host.role === 'full' && host.features?.modelSelection"
          :host="host" :thread-id="id" :model="model" :effort="effort" :saving="savingModel"
          :disabled="busy || !connected || running" @current="applyModel" @select="changeModel" />
        <small v-else>{{ host.name }}</small>
        <button v-if="host.protocol === 'ordinary' && host.role === 'full'" class="hub-link windows-speed"
          :disabled="busy || !connected || running" @click="changeSpeed" :aria-pressed="!requiresStandard && speed === 'fast'"
          :title="!requiresStandard && speed === 'standard' ? '开启 Fast，可能增加费用' : '切换到标准速度'">
          {{ requiresStandard ? '设为标准' : speed === 'fast' ? '⚡ Fast' : speed === 'standard' ? '标准速度' : '设为标准' }}
        </button>
        <button v-if="target && host.features?.interrupt" class="hub-link" :disabled="busy || !connected || stopping === target" @click="stop">
          {{ stopping === target ? '正在停止…' : '停止' }}
        </button>
        <button v-if="target && host.features?.messageIntents.steer" class="hub-link"
          :disabled="!canSend" @click="send('steer')">引导</button>
        <button v-if="host.features?.messageIntents.queue" class="agent-create" :disabled="!canSend"
          @click="send(defaultIntent)">{{ running ? '排队' : '发送' }}</button>
        <button v-else-if="host.features?.messageIntents.send" class="agent-create"
          :disabled="running || !canSend" @click="send('send')">仅空闲时发送</button>
        <small v-else>未开放普通发送</small>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import ThreadConversation from '../content/ThreadConversation.vue'
import ThreadQuestionCard from '../content/ThreadQuestionCard.vue'
import WindowsModelPicker from './WindowsModelPicker.vue'
import type { Host, Earlier, ThreadView, RemoteQueue } from '../../shared/hub'
import { requestKey, threadKey } from '../../shared/hubKeys'
import type { UiMessage, UiServerRequestReply } from '../../types/codex'
import { describe, hub, HubFailure, requestId, scopeOf } from './client'
import { isAndroidConversationCacheEnabled, readAndroidConversationCache, writeAndroidConversationCache } from '../../cache/androidConversationCache'

import { windowsModelOf, windowsSpeedOf, type CreatedWindowsThread, type WindowsSpeed, type WindowsModelChange, type WindowsModelState } from '../../shared/windows'
import { normalizeReasoningEffort } from '../../modelCapabilities'
import type { ReasoningEffort } from '../../types/codex'
const props = defineProps<{ host: Host; id: string; created?: CreatedWindowsThread }>()
const emit = defineEmits<{ refresh: []; disconnected: [error: unknown]; uncertain: [] }>()
const scope = { ...scopeOf(props.host), threadId: props.id }
const abort = new AbortController()
const view = shallowRef<ThreadView>()
const draft = ref(''), busy = ref(false), error = ref(''), stopping = ref('')
const connected = ref(false), loading = ref(false)
const speed = ref<WindowsSpeed | null>(props.created?.speed ?? null)
const requiresStandard = ref(props.created?.speed === null)
const canSend = computed(() => !!draft.value.trim() && !busy.value && connected.value && !requiresStandard.value)
const model = ref(''), effort = ref<ReasoningEffort | null>(null)
const savingModel = ref<'model' | 'effort' | ''>('')
function applyModel(state: WindowsModelChange) {
  if (state.model !== model.value || state.effort !== undefined) effort.value = state.effort ?? null
  model.value = state.model
}
async function changeModel(change: WindowsModelChange) {
  if (busy.value || !connected.value || running.value || props.host.role !== 'full') return
  const isEffort = change.effort !== undefined
  if (isEffort ? change.model !== model.value : change.model === model.value) return
  busy.value = true
  savingModel.value = isEffort ? 'effort' : 'model'
  error.value = ''
  try {
    const result = isEffort
      ? await hub<WindowsModelState>('windowsEffort', { ...scope, expectedModel: change.model, effort: change.effort })
      : await hub<WindowsModelState>('windowsModel', { ...scope, model: change.model })
    if (abort.signal.aborted) return
    applyModel(result)
    if (result.serviceTier !== undefined) speed.value = windowsSpeedOf(result.serviceTier)
  } catch (err) {
    if (abort.signal.aborted) return
    error.value = describe(err)
    if (err instanceof HubFailure && ['RESULT_UNKNOWN','MODEL_CHANGED'].includes(err.message)) {
      applyModel({ model: '', effort: null })
      void refresh()
    }
  } finally { busy.value = false; savingModel.value = '' }
}
async function changeSpeed() {
  if (busy.value || !connected.value || running.value || props.host.role !== 'full') return
  busy.value = true
  error.value = ''
  try {
    const result = await hub<{ speed: WindowsSpeed }>('windowsSpeed', { ...scope, speed: !requiresStandard.value && speed.value === 'standard' ? 'fast' : 'standard' })
    speed.value = result.speed
    requiresStandard.value = false
  } catch (err) {
    speed.value = null
    error.value = describe(err)
  } finally { busy.value = false }
}
const queue = ref<RemoteQueue>([])
const history = shallowRef<Earlier>()
const cacheId = threadKey(props.host, props.id)
const cached = shallowRef<UiMessage[]>([])
const rendered = computed(() => view.value ? messages.value : cached.value)
let cacheTimer: number | undefined
function saveCache() {
  if (!view.value || !isAndroidConversationCacheEnabled()) return
  void writeAndroidConversationCache(cacheId, {
    messages: messages.value, sessionRevision: '', updatedAtIso: new Date().toISOString(),
    hasMoreOlder: more.value, requiresHydration: true,
  })
}
function scheduleSave() {
  if (!isAndroidConversationCacheEnabled() || cacheTimer !== undefined) return
  cacheTimer = window.setTimeout(() => { cacheTimer = undefined; saveCache() }, 1800)
}
const defaultIntent = computed(() => props.host.protocol === 'ordinary' && !running.value ? 'send' : 'queue')
const running = computed(() => view.value?.runtime === 'active' || !!target.value)
const target = computed(() => {
  const last = view.value?.turns.at(-1)
  return last?.status === 'inProgress' ? last.turnId : undefined
})
const status = computed(() => !connected.value ? cached.value.length && !view.value ? '本地缓存 · 正在同步' : '正在连接…' : running.value ? '执行中' : '已连接')

const more = computed(() => !!((history.value ?? view.value)?.truncatedTurns || (history.value ?? view.value)?.earlierCursor))
const messages = computed<UiMessage[]>(() => {
  const list: UiMessage[] = []
  for (const [turnIndex,turn] of [...(history.value?.turns || []), ...(view.value?.turns || [])].entries()) {
    const { turnId } = turn
    for (const [n,item] of turn.items.entries()) {
      const role = item.type === 'agentMessage' ? 'assistant' : ['userMessage','steeringUserMessage'].includes(item.type) ? 'user' : null
      if (!role) continue
      const text = item.text || (Array.isArray(item.content) ? item.content.map(v => typeof v?.text === 'string' ? v.text : '').join('\n') : '')
      if (!text) continue
      list.push({ id: turnId + ':' + (item.id || n), text, role, turnId, turnIndex,
        messagePhase: item.phase === 'commentary' ? 'commentary' : undefined })
    }
    if (turn.error) list.push({ id: turnId + ':error', role: 'system', text: turn.error.message, turnIndex, turnId })
  }
  return list
})
async function loadEarlier() {
  const first = history.value || view.value
  if (!first?.turns.length || loading.value || !more.value) return
  loading.value = true
  try {
    const older = await hub<Earlier>('history', { ...scope, before: first.turns[0].turnId, cursor: first.earlierCursor || '' }, abort.signal)
    const ids = new Set([...first.turns, ...(view.value?.turns || [])].map(t => t.turnId))
    const rows = older.turns.filter(t => !ids.has(t.turnId))
    history.value = { ...older, turns: [...rows, ...(history.value?.turns || [])],
      ...(rows.length ? {} : { earlierCursor: null, truncatedTurns: 0 }) }
    scheduleSave()
  } catch (err) { error.value = describe(err) }
  finally { loading.value = false }
}

const pending = computed(() => view.value?.requests?.[0])
const question = computed(() => {
  const row = pending.value
  if (!row) return
  return { ...row, requestKey: requestKey(props.host, props.id, row), threadId: props.id,
    receivedAtIso: new Date().toISOString(), turnId: String(row.params.turnId || ''), itemId: String(row.params.itemId || '') }
})
const approvalText = computed(() => {
  const p = pending.value?.params
  return JSON.stringify(p, null, 2)
})
const canReply = computed(() => {
  const r = pending.value
  if (!r || !connected.value || props.host.role !== 'full' || r.params.threadId !== props.id) return false
  if (typeof r.id === 'string') {
    if (!/^[a-zA-Z0-9_-]+$/.test(r.id)) return false
    try { JSON.parse(r.id); return false } catch { /* ordinary string ID */ }
  }
  if (r.method === 'item/tool/requestUserInput') return props.host.features?.userInput
  if (!props.host.features?.approval) return false
  if (r.method === 'mcpServer/elicitation/request') {
    const schema = r.params.requestedSchema as { properties?: object } | undefined
    return r.params.mode === 'form' && schema?.properties && Object.keys(schema.properties).length === 0
  }
  return ['item/commandExecution/requestApproval','item/fileChange/requestApproval','item/permissions/requestApproval'].includes(r.method)
})
function allows(choice: string) {
  const options = pending.value?.params.availableDecisions
  return !Array.isArray(options) || options.includes(choice)
}

async function act(op: string, fields: object) {
  if (!connected.value || busy.value) return false
  busy.value = true
  error.value = ''
  try {
    await hub(op, { ...scope, ...fields })
    if (!abort.signal.aborted) {
      emit('refresh')
      void loadQueue()
      if (!props.host.features?.stream || op === 'reply') void refresh()
    }
    return true
  } catch (err) {
    if (abort.signal.aborted) return false
    error.value = describe(err)
    if (err instanceof HubFailure && err.message === 'STANDARD_REQUIRED') requiresStandard.value = true
    if (err instanceof HubFailure && err.message === 'RESULT_UNKNOWN') {
      emit('uncertain')
      if (op === 'message') draft.value = ''
    }
    void refresh()
    return false
  } finally { busy.value = false }
}
async function send(intent: 'send'|'queue'|'steer') {
  if (!canSend.value || !props.host.features?.messageIntents[intent] || intent === 'steer' && !target.value) return
  const action = { intent, text: draft.value, clientRequestId: requestId(),
    ...(intent === 'steer' && { expectedTurnId: target.value }) }
  if (await act('message', { action })) draft.value = ''
}
async function stop() {
  const expectedTurnId = target.value
  if (expectedTurnId && await act('interrupt', { action: { expectedTurnId, clientRequestId: requestId() } })) stopping.value = expectedTurnId
}
function decide(decision: string) { return act('reply', { key: question.value?.requestKey, answer: { decision } }) }
function answer(reply: UiServerRequestReply) { return act('reply', { key: reply.requestKey, answer: reply.result }) }

let source: EventSource | undefined, interval: number | undefined
let revision = 0, queueVersion = 0
async function loadQueue() {
  if (!props.host.features?.queue) return
  const version = ++queueVersion
  try {
    const result = await hub<RemoteQueue>('queue', scope, abort.signal)
    if (version === queueVersion) queue.value = result
  } catch { queue.value = [] }
}
function apply(next: ThreadView) {
  if (abort.signal.aborted || next.threadId !== props.id) return
  revision++
  const initial = !view.value
  const old = target.value
  view.value = next
  const currentModel = windowsModelOf(next)
  if (currentModel) applyModel({ model: currentModel, effort: next.controls?.effort === undefined
    ? undefined : normalizeReasoningEffort(next.controls.effort) || null })
  const tier = next.controls?.serviceTier
  if (tier !== undefined) speed.value = windowsSpeedOf(tier)
  if (next.requiresStandard !== undefined) requiresStandard.value = next.requiresStandard
  else if (next.turns.length || speed.value === 'standard') requiresStandard.value = false
  cached.value = []
  scheduleSave()
  connected.value = true
  if (initial || old !== target.value) {
    stopping.value = ''
    void loadQueue()
  }
}
async function refresh() {
  const before = revision
  try {
    const result = await hub<ThreadView>('view', scope, abort.signal)
    if (revision === before) apply(result)
  } catch (err) {
    if (!abort.signal.aborted) emit('disconnected', err)
  }
}
onMounted(() => {
  void readAndroidConversationCache(cacheId).then(result => {
    if (!abort.signal.aborted && !view.value && result) cached.value = result.messages
  })
  if (props.host.features?.stream && typeof EventSource !== 'undefined') {
    const events = new EventSource('/hub-api/events?' + new URLSearchParams(scope))
    source = events
    events.addEventListener('view', e => apply(JSON.parse((e as MessageEvent).data)))
    events.addEventListener('retrying', () => { connected.value = false })
    events.onerror = () => {
      events.close()
      if (!abort.signal.aborted) emit('disconnected', new HubFailure('DESKTOP_DISCONNECTED'))
    }
  } else {
    const poll = async () => {
      await refresh()
      if (!abort.signal.aborted) interval = window.setTimeout(poll, running.value ? 2500 : 10000)
    }
    void poll()
  }
})
onUnmounted(() => {
  abort.abort()
  source?.close()
  window.clearTimeout(interval)
  window.clearTimeout(cacheTimer)
})
</script>
