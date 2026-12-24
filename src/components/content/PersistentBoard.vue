<template>
  <dialog ref="dialog" class="persistent-board" aria-labelledby="persistent-title" @close="emit('close')" @click.self="dialog?.close()">
    <section class="persistent-body">
      <header>
        <div>
          <h2 id="persistent-title">{{ t('Long tasks') }} <span>· Persistent</span></h2>
          <p>{{ t('Active in loaded chats') }} · {{ tasks.filter(task => task.active).length }} / {{ tasks.length }}</p>
        </div>
        <button class="board-close" :aria-label="t('Close')" @click="dialog?.close()">×</button>
      </header>
      <div class="persistent-list">
        <p v-if="!tasks.length" class="board-empty">{{ t('No Persistent chats loaded. Enable Persistent in the composer to track a long task.') }}</p>
        <article v-for="task in tasks" :key="task.id" :class="{ selected: task.id === selectedId }">
          <button class="board-thread" @click="emit('select', task.id)">
            <span class="board-title"><small>{{ task.project }}</small><strong>{{ task.title || t('New chat') }}</strong></span>
            <span class="board-status" :class="{ active: task.active }">{{ status(task) }}</span>
            <span aria-hidden="true">›</span>
          </button>
          <dl>
            <template v-if="task.current">
              <dt>{{ t('Current stage') }}</dt><dd>{{ task.current === 'Thinking' ? t('Reasoning…') : t(task.current) }}</dd>
            </template>
            <template v-if="task.next">
              <dt>{{ t('Next stage') }}</dt><dd>{{ task.next }}</dd>
            </template>
            <template v-if="task.wakeAt">
              <dt>{{ t('Estimated wake') }}</dt><dd>{{ task.wakeAt > now ? new Date(task.wakeAt).toLocaleString() : t('Waiting for Codex to resume') }}</dd>
            </template>
            <template v-if="elapsedTime(task, now) !== null">
              <dt>{{ t('Turn elapsed') }}</dt><dd>{{ duration(elapsedTime(task, now)!) }}</dd>
            </template>
            <template v-if="task.queue">
              <dt>{{ t('Queued') }}</dt><dd>{{ task.queue }}</dd>
            </template>
          </dl>
          <div v-if="task.goal" class="board-goal">
            <p><b>{{ t('Goal') }} · {{ t(goalLabels[task.goal.status]) }}</b> {{ task.goal.objective }}</p>
            <p>{{ t('Goal time') }} {{ duration(task.goal.timeUsedSeconds) }} · {{ task.goal.tokensUsed.toLocaleString() }} / {{ task.goal.tokenBudget?.toLocaleString() ?? t('No limit') }} Tokens</p>
            <progress v-if="task.goal.tokenBudget" :value="task.goal.tokensUsed" :max="task.goal.tokenBudget" />
            <template v-if="task.id === selectedId">
              <button v-if="!editing" class="budget-edit" :disabled="loading" @click="edit(task)">{{ t('Edit goal budget') }}</button>
              <form v-else @submit.prevent="save(task, false)">
                <label>{{ t('Goal token budget') }}
                  <input v-model="draft" inputmode="numeric" autocomplete="off" :disabled="loading || saving" />
                </label>
                <div class="budget-actions">
                  <button class="budget-save" :disabled="loading || saving">{{ t('Save budget') }}</button>
                  <button v-if="task.goal.tokenBudget !== null" type="button" :disabled="loading || saving" @click="save(task, true)">{{ t('Remove limit') }}</button>
                  <button type="button" :disabled="saving" @click="editing = false">{{ t('Cancel') }}</button>
                </div>
                <p v-if="validation || error" role="alert">{{ validation || error }}</p>
              </form>
            </template>
          </div>
          <p v-else-if="selectedId === task.id" class="board-help">{{ error || (loading ? t('Loading goal…') : t('Set a goal in the composer to manage a token budget.')) }}</p>
        </article>
      </div>
    </section>
  </dialog>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount, ref, watch } from 'vue'
import { elapsedTime, type PersistentTask } from '../../task/persistentTasks'
import { useUiLanguage } from '../../composables/useUiLanguage'

const props = defineProps<{
  tasks: PersistentTask[]
  selectedId: string
  loading: boolean
  error: string
  saveBudget: (threadId: string, budget: number | null) => Promise<boolean>
}>()
const emit = defineEmits<{ close: []; select: [id: string] }>()
const { t } = useUiLanguage()
const dialog = ref<HTMLDialogElement>()
const now = ref(Date.now())
const draft = ref('')
const editing = ref(false)
const saving = ref(false)
const validation = ref('')
let timer: number
const stateLabels = {
  running: 'Working', starting: 'Starting Codex task', waiting_approval: 'Approval required',
  waiting_user_input: 'Waiting for your input', queued: 'Queued', steering: 'Steering task',
  completed: 'Complete', failed: 'Task failed', canceled: 'Canceled', idle: 'Idle',
}
const goalLabels = {
  active: 'Active', paused: 'Paused', blocked: 'Blocked', usageLimited: 'Usage limited',
  budgetLimited: 'Budget limited', complete: 'Complete',
}

function status(task: PersistentTask) {
  return t(task.resting ? 'Resting' : stateLabels[task.state])
}

function duration(seconds: number) {
  const pad = (n: number) => String(Math.floor(n)).padStart(2, '0')
  return [seconds / 3600, seconds / 60 % 60, seconds % 60].map(pad).join(':')
}

function edit(task: PersistentTask) {
  draft.value = task.goal?.tokenBudget?.toString() ?? ''
  validation.value = ''
  editing.value = true
}

async function save(task: PersistentTask, clear: boolean) {
  if (saving.value || props.loading || task.id !== props.selectedId || !task.goal) return
  const budget = clear ? null : Number(draft.value)
  if (!clear && (!/^\d+$/.test(draft.value.trim()) || !Number.isSafeInteger(budget) || !budget)) {
    validation.value = t('Enter a positive whole number')
    return
  }
  validation.value = ''
  saving.value = true
  try {
    if (await props.saveBudget(task.id, budget)) editing.value = false
  } finally {
    saving.value = false
  }
}

watch(() => {
  const goal = props.tasks.find(task => task.id === props.selectedId)?.goal
  return [props.selectedId, goal?.createdAt, goal?.objective, goal?.tokenBudget].join(':')
}, () => { editing.value = false })
onMounted(() => {
  dialog.value?.showModal()
  timer = window.setInterval(() => { now.value = Date.now() }, 1000)
})
onBeforeUnmount(() => window.clearInterval(timer))
</script>

<style scoped>
@reference "tailwindcss";
.persistent-board { @apply m-auto w-[min(35rem,94vw)] overflow-hidden rounded-2xl border border-zinc-200 bg-white text-zinc-900 shadow-2xl; }
.persistent-board::backdrop { background: rgb(0 0 0 / .35); }
.persistent-body { @apply flex max-h-[86dvh] flex-col text-sm; }
header { @apply flex items-center justify-between border-b border-inherit px-4 py-3; }
h2 { @apply m-0 text-base font-semibold; }
h2 span, header p, .board-title small, dt, .board-help, .board-empty { @apply opacity-65; }
p { @apply m-0 text-xs leading-relaxed; }
button { @apply cursor-pointer disabled:cursor-default disabled:opacity-50; }
.board-close { @apply size-9 rounded-full text-lg; }
.persistent-list { @apply flex min-h-0 flex-col gap-2 overflow-y-auto overscroll-contain p-3; }
article { @apply rounded-xl border border-zinc-200 px-3 py-2; overflow-wrap: anywhere; }
article.selected { @apply border-sky-500; }
.board-thread { @apply flex w-full items-center gap-2 text-left; }
.board-title { @apply flex min-w-0 flex-1 flex-col; }
.board-title strong { @apply line-clamp-2; }
.board-status { @apply shrink-0 text-xs; }
.board-status.active, .budget-edit { @apply text-sky-700; }
dl { @apply mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs leading-relaxed tabular-nums; }
dd { @apply m-0 min-w-0; }
.board-goal { @apply mt-2 rounded-lg bg-zinc-100 px-3 py-2 tabular-nums; }
progress { @apply my-1 block h-1.5 w-full accent-sky-600; }
form { @apply mt-2 text-xs; }
input { @apply mt-1 block w-full rounded-lg border border-zinc-400 bg-transparent px-2 py-1 text-base; }
.budget-actions { @apply mt-2 flex flex-wrap gap-1; }
.budget-actions button, .budget-edit { @apply rounded-lg py-2 text-xs; }
.budget-actions button { @apply px-2; }
.budget-save { @apply bg-sky-700 text-white; }
[role="alert"] { @apply text-red-600; }
</style>
