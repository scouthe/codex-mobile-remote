<template>
  <button type="button" class="hub-link win-model-trigger" aria-haspopup="dialog"
    :aria-label="'选择 Windows 模型：' + (model || '未指定')" :title="model || '选择模型'"
    :disabled="disabled" @click="open('model')">
    <span>{{ saving === 'model' ? '切换中…' : modelLabel }}</span>
    <IconTablerChevronDown aria-hidden="true" />
  </button>
  <button v-if="host.features?.reasoningEffort" type="button" class="hub-link win-effort-trigger" aria-haspopup="dialog"
    :aria-label="'思考强度：' + effortLabel" :title="'思考强度：' + effortLabel" :disabled="disabled"
    :class="{ 'is-persistent': effort === 'persistent' }" @click="open('effort')">
    {{ saving === 'effort' ? '切换中…' : effortLabel }}
    <IconTablerChevronDown aria-hidden="true" />
  </button>
  <dialog ref="dialog" class="windows-folder win-model-dialog hub-main" aria-labelledby="win-model-heading"
    @close="cancel" @keydown.stop>
    <header>
      <div><h2 id="win-model-heading">{{ mode === 'model' ? '选择模型' : '思考强度' }}</h2>
        <small>{{ mode === 'model' ? host.name : model }} · 仅当前对话</small></div>
      <button type="button" class="hub-link" aria-label="关闭模型列表" @click="dialog?.close()">✕</button>
    </header>
    <input v-if="mode === 'model' && options.length > 8" v-model="search" type="search" aria-label="搜索模型" placeholder="搜索模型" />
    <p v-if="loading" role="status">正在读取 Windows 模型…</p>
    <template v-else-if="error || !options.length">
      <p role="alert">{{ error || 'Windows 没有返回可选模型。' }}</p>
      <button type="button" class="hub-link" @click="load">重新加载</button>
    </template>
    <div v-else-if="mode === 'effort'" class="win-model-options">
      <template v-if="selected?.efforts.length">
        <button v-for="level in selected.efforts" :key="level" type="button" class="hub-link"
          :aria-pressed="effort === level" :disabled="disabled" @click="chooseEffort(level)">
          <span>{{ labels[level] }}
            <small v-if="level === 'persistent'">{{ effort === level ? '再次点击，恢复' + restoreLabel : '持续推理，可能增加时间和用量' }}</small>
            <small v-else-if="selected.defaultEffort === level">模型默认</small>
          </span>
          <span v-if="effort === level" aria-hidden="true">✓</span>
        </button>
      </template>
      <p v-else>Windows 未提供该模型的思考强度选项。</p>
    </div>
    <div v-else class="win-model-options">
      <button v-for="option in filtered" :key="option.id" type="button" class="hub-link"
        :aria-pressed="model === option.id" :disabled="disabled" @click="choose(option.id)">
        <span>{{ option.label }}<small v-if="option.id !== option.label">{{ option.id }}</small></span>
        <span v-if="model === option.id" aria-hidden="true">✓</span>
      </button>
      <p v-if="!filtered.length">没有匹配的模型</p>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import type { Host } from '../../shared/hub'
import type { WindowsModels, WindowsModelChange } from '../../shared/windows'
import type { ReasoningEffort } from '../../types/codex'
import { describe, hub, scopeOf } from './client'
import IconTablerChevronDown from '../icons/IconTablerChevronDown.vue'

const props = defineProps<{ host: Host; threadId: string; model: string; effort: ReasoningEffort | null;
  disabled: boolean; saving: 'model' | 'effort' | '' }>()
const emit = defineEmits<{ select: [change: WindowsModelChange]; current: [state: WindowsModelChange] }>()
const mode = ref<'model' | 'effort'>('model')
const labels: Record<ReasoningEffort, string> = {
  none: '无', minimal: '最低', low: '低', medium: '中', high: '高', xhigh: '极高',
  max: 'Max', ultra: 'Ultra', persistent: '∞ Persistent',
}
const effortLabel = computed(() => props.effort ? labels[props.effort] : '思考强度')
const modelLabel = computed(() => {
  if (!props.model) return '选择模型'
  if (props.effort !== 'persistent') return props.model
  const match = /^gpt-(\d+(?:\.\d+)?)-(astra|sol)$/i.exec(props.model)
  return match ? match[1] + ' ' + (match[2].toLowerCase() === 'astra' ? 'Astra' : 'Sol') : props.model
})
const dialog = ref<HTMLDialogElement>()
const options = ref<WindowsModels['models']>([])
const selected = computed(() => options.value.find(m => m.id === props.model))
const previous = ref<ReasoningEffort | null>(null)
watch(() => props.model, () => { previous.value = null })
const restore = computed(() => {
  const last = previous.value
  return last && selected.value?.efforts.includes(last) ? last : selected.value?.defaultEffort ?? null
})
const restoreLabel = computed(() => restore.value ? labels[restore.value] : '模型默认')
const loading = ref(false), error = ref(''), search = ref('')
const filtered = computed(() => {
  const query = search.value.toLowerCase().trim()
  return options.value.filter(m => (m.label + ' ' + m.id).toLowerCase().includes(query))
})
let request: AbortController | undefined
function cancel() { request?.abort() }
function open(tab: 'model' | 'effort') {
  if (props.disabled) return
  mode.value = tab
  search.value = ''
  dialog.value?.showModal()
  void load()
}
async function load() {
  cancel()
  const controller = request = new AbortController()
  const before = { model: props.model, effort: props.effort }
  loading.value = true
  options.value = []
  error.value = ''
  try {
    const data = await hub<WindowsModels>('windowsModels', { ...scopeOf(props.host), threadId: props.threadId }, controller.signal)
    if (controller.signal.aborted) return
    options.value = data.models
    if (data.current && before.model === props.model && before.effort === props.effort) {
      emit('current', { model: data.current, effort: data.effort })
    }
  } catch (err) {
    if (!controller.signal.aborted) error.value = describe(err)
  } finally { if (!controller.signal.aborted) loading.value = false }
}
function choose(id: string) {
  if (props.disabled) return
  dialog.value?.close()
  if (id !== props.model) emit('select', { model: id })
}
function chooseEffort(level: ReasoningEffort) {
  if (props.disabled || !selected.value?.efforts.includes(level)) return
  dialog.value?.close()
  if (level === 'persistent' && props.effort !== level) previous.value = props.effort
  const effort = level === 'persistent' && props.effort === level ? restore.value : level
  if (effort !== props.effort) emit('select', { model: props.model, effort })
}
watch(() => props.disabled, disabled => { if (disabled) dialog.value?.close() })
onUnmounted(cancel)
</script>
