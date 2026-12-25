<template>
  <section class="question-card" :class="{ 'is-async': !blocking }" :aria-label="t('Codex question')" :aria-busy="saving">
    <header class="question-head">
      <span class="question-kicker">{{ blocking ? t('Waiting for your input') : t('Optional reply · task continues') }}</span>
      <span v-if="questions.length > 1" class="question-count">{{ index + 1 }} / {{ questions.length }}</span>
      <span v-if="requestCount > 1">{{ t('{count} pending', { count: requestCount }) }}</span>
      <button v-if="!blocking" type="button" :aria-expanded="!collapsed" @click="collapsed = !collapsed">
        {{ collapsed ? t('Show question') : t('Collapse') }}
      </button>
    </header>
    <template v-if="current && !collapsed">
      <div :key="current.id" class="question-content" aria-live="polite">
        <p v-if="current.header && current.header !== current.question" class="question-category">{{ current.header }}</p>
        <h3 class="question-title">{{ current.question || current.header }}</h3>
        <div v-if="current.options.length" class="question-choices" :aria-label="current.question" role="group">
          <button v-for="(option, n) in current.options" :key="n" type="button"
            class="question-choice" :aria-pressed="selected === n"
            :disabled="saving" @click="choose(n)">
            <span class="question-number">{{ n + 1 }}</span>
            <span class="question-copy">
              <strong>{{ option.label }}</strong>
              <small v-if="option.description">{{ option.description }}</small>
            </span>
            <span v-if="selected === n" aria-hidden="true">✓</span>
          </button>
        </div>
        <label v-if="current.isOther || !current.options.length" class="question-text"
          :class="{ 'is-selected': selected === -1 }">
          <span>{{ current.options.length ? t('Other answer') : t('Your answer') }}</span>
          <input v-if="current.isSecret" :value="draft" type="password" autocomplete="new-password"
            :disabled="saving" @input="edit" @keydown.enter.prevent="advance" />
          <textarea v-else :value="draft" rows="2" :disabled="saving" :placeholder="t('Type your answer…')"
            @input="edit" @keydown.ctrl.enter.prevent="advance" @keydown.meta.enter.prevent="advance" />
        </label>
      </div>
      <p v-if="failed" role="alert" class="question-error">{{ t('Could not send your answers. Try again.') }}</p>
      <footer class="question-actions">
        <button v-if="index" type="button" :disabled="saving" @click="index--">{{ t('Previous question') }}</button>
        <button type="button" class="question-skip" :disabled="saving" @click="advance($event, true)">
          {{ skipWillSend ? t('Skip & send') : t('Skip') }}
        </button>
        <button type="button" class="question-confirm" :disabled="saving || !canAdvance" @click="advance">
          {{ saving ? t('Submitting…') : index + 1 < questions.length ? t('Next question') : t('Submit answers') }}
        </button>
      </footer>
    </template>
    <p v-else-if="!current" role="alert">{{ t('This question could not be displayed.') }}</p>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { useUiLanguage } from '../../composables/useUiLanguage'
import { isBlockingRequest, parseToolQuestions } from '../../userQuestions'
import type { UiServerRequest, UiServerRequestReply } from '../../types/codex'

const props = defineProps<{
  request: UiServerRequest
  requestCount: number
  answer: (reply: UiServerRequestReply) => Promise<boolean>
}>()
const { t } = useUiLanguage()
const questions = computed(() => parseToolQuestions(props.request.params))
const blocking = computed(() => isBlockingRequest(props.request))
const index = ref(0)
const collapsed = ref(false)
const saving = ref(false)
const failed = ref(false)
const choices = ref<number[]>([])
const drafts = ref<string[]>([])
const skipped = ref<boolean[]>([])
const current = computed(() => questions.value[index.value])
const selected = computed(() => choices.value[index.value])
const draft = computed(() => drafts.value[index.value] ?? '')

function choose(n: number) {
  choices.value[index.value] = n
  failed.value = false
}

function edit(event: Event) {
  drafts.value[index.value] = (event.target as HTMLInputElement | HTMLTextAreaElement).value
  choose(-1)
}

function value(i: number): string {
  const question = questions.value[i]
  if (!question) return ''
  const n = choices.value[i]
  if (n !== -1) return question.options[n]?.label ?? ''
  const text = drafts.value[i] ?? ''
  return question.isSecret ? text : text.trim()
}

const canAdvance = computed(() => Boolean(value(index.value)))
const skipWillSend = computed(() => index.value === questions.value.length - 1
  && skipped.value.slice(0, index.value).some(skip => !skip))

async function advance(event: Event, skip = false) {
  if (saving.value || (!skip && !canAdvance.value) || (event instanceof KeyboardEvent && event.isComposing)) return
  skipped.value[index.value] = skip
  if (index.value + 1 < questions.value.length) {
    index.value++
    return
  }
  const missing = questions.value.findIndex((_, i) => !skipped.value[i] && !value(i))
  if (missing >= 0) {
    index.value = missing
    return
  }
  // Omit skipped IDs, including any text typed before pressing Skip.
  const answers = Object.fromEntries(questions.value.flatMap((q, i) =>
    skipped.value[i] ? [] : [[q.id, { answers: [value(i)] }]]))
  saving.value = true
  failed.value = false
  try {
    failed.value = !await props.answer({ id: props.request.id, requestKey: props.request.requestKey, result: { answers } })
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
@reference "tailwindcss";
.question-card {
  @apply mx-auto flex w-full flex-col gap-3 rounded-3xl border border-zinc-200 bg-white p-4 text-zinc-900 shadow-sm;
  max-width: min(var(--chat-column-max, 45rem), 100%);
  max-height: min(63dvh, 35rem);
  overflow-wrap: anywhere;
}
.question-card.is-async { max-height: min(44dvh, 25rem); }
.question-head, .question-actions { @apply flex shrink-0 items-center gap-2 text-xs text-zinc-500; }
.question-kicker { @apply font-medium; }
.question-count { @apply rounded-full bg-zinc-100 px-2 py-0.5 tabular-nums; }
.question-head button { @apply ml-auto border-0 bg-transparent p-1; }
.question-content { @apply min-h-0 overflow-y-auto overscroll-contain; }
.question-category { @apply m-0 text-xs text-zinc-500; }
.question-title { @apply m-0 whitespace-pre-wrap text-base font-semibold leading-6; }
.question-choices { @apply mt-3 flex flex-col gap-1.5; }
.question-choice {
  @apply flex min-h-11 w-full items-center gap-2.5 rounded-xl border border-transparent bg-zinc-50 px-3 py-2 text-left transition-colors hover:bg-zinc-100;
  color: inherit;
}
.question-choice[aria-pressed="true"] { @apply border-zinc-400 bg-zinc-100; }
.question-number { @apply text-xs tabular-nums text-zinc-500; }
.question-copy { @apply min-w-0 flex-1 text-sm; }
.question-copy strong { @apply font-medium; }
.question-copy small { @apply mt-0.5 block whitespace-pre-wrap text-xs text-zinc-500; }
.question-text { @apply mt-3 block text-xs text-zinc-500; }
.question-text input, .question-text textarea {
  @apply mt-1 block w-full resize-none rounded-xl border border-zinc-200 bg-transparent px-3 py-2 text-base text-zinc-900 outline-none;
}
.question-text.is-selected :is(input, textarea), .question-text :focus { @apply border-zinc-500; }
.question-actions button { @apply min-h-10 rounded-full border-0 bg-transparent px-2 text-sm sm:px-4; }
.question-actions .question-skip { @apply ml-auto border border-zinc-300 px-3 text-zinc-700; }
.question-actions .question-confirm { @apply bg-zinc-900 px-3 text-white; }
.question-card button:disabled { @apply cursor-not-allowed opacity-45; }
.question-error { @apply m-0 text-xs text-red-600; }
</style>
