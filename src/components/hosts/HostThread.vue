<template>
  <div class="agent-project-path">{{ view?.title || '远程对话' }} · {{ host.role === 'view' ? '只读' : status }}</div>
  <div v-if="error" class="agent-notice" role="alert">{{ error }}</div>
  <ThreadConversation :messages="messages" :pending-requests="[]" :live-overlay="null" :is-loading="!view"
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
        <button type="button" :disabled="busy" @click="decide('decline')">拒绝</button>
        <button type="button" :disabled="busy" @click="decide('accept')">同意此请求</button>
      </template>
      <p v-else>这台电脑有待处理的请求，请在 Windows Desktop 上确认。</p>
    </div>
    <div v-if="host.role !== 'view'" class="agent-composer">
      <textarea v-model="draft" :disabled="!connected || busy" :placeholder="'向 ' + host.name + ' 发送消息…'"
        aria-label="远程消息" @keydown.ctrl.enter.prevent="send('queue')" />
      <div class="agent-composer-controls">
        <small>{{ host.name }}</small>
        <button v-if="target && host.features?.interrupt" class="hub-link" :disabled="busy || !connected || stopping === target" @click="stop">
          {{ stopping === target ? '正在停止…' : '停止' }}
        </button>
        <button v-if="target && host.features?.messageIntents.steer" class="hub-link"
          :disabled="!draft.trim() || busy || !connected" @click="send('steer')">引导</button>
        <button v-if="host.features?.messageIntents.queue" class="agent-create" :disabled="!draft.trim() || busy || !connected"
          @click="send('queue')">{{ running ? '排队' : '发送' }}</button>
        <button v-else-if="host.features?.messageIntents.send" class="agent-create"
          :disabled="running || !draft.trim() || busy || !connected" @click="send('send')">仅空闲时发送</button>
        <small v-else>未开放普通发送</small>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef } from 'vue'
import ThreadConversation from '../content/ThreadConversation.vue'
import ThreadQuestionCard from '../content/ThreadQuestionCard.vue'
import type { Host, Earlier, ThreadView, RemoteQueue } from '../../shared/hub'
import { requestKey, threadKey } from '../../shared/hubKeys'
import type { UiMessage, UiServerRequestReply } from '../../types/codex'
import { describe, hub, HubFailure, scopeOf } from './client'

const props = defineProps<{ host: Host; id: string }>()
const emit = defineEmits<{ refresh: []; disconnected: [error: unknown]; uncertain: [] }>()
const scope = { ...scopeOf(props.host), threadId: props.id }
const abort = new AbortController()
const view = shallowRef<ThreadView>()
const draft = ref(''), busy = ref(false), error = ref(''), stopping = ref('')
const connected = ref(false), loading = ref(false)
const queue = ref<RemoteQueue>([])
const history = shallowRef<Earlier>()
const running = computed(() => view.value?.runtime === 'active' || !!target.value)
const target = computed(() => {
  const last = view.value?.turns.at(-1)
  return last?.status === 'inProgress' ? last.turnId : undefined
})
const status = computed(() => !connected.value ? '正在连接…' : running.value ? '执行中' : '已连接')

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
  return ['item/commandExecution/requestApproval','item/fileChange/requestApproval'].includes(r.method)
})
function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (v,i) => ([4,6,8,10].includes(i) ? '-' : '') + v.toString(16).padStart(2,'0')).join('')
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
    if (err instanceof HubFailure && err.message === 'RESULT_UNKNOWN') {
      emit('uncertain')
      if (op === 'message') draft.value = ''
    }
    void refresh()
    return false
  } finally { busy.value = false }
}
async function send(intent: 'send'|'queue'|'steer') {
  if (!draft.value.trim() || !props.host.features?.messageIntents[intent] || intent === 'steer' && !target.value) return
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
  const old = target.value
  view.value = next
  connected.value = true
  if (old !== target.value) {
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
  void loadQueue()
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
onUnmounted(() => { abort.abort(); source?.close(); window.clearTimeout(interval) })
</script>
