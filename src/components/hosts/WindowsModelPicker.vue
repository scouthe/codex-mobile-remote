<template>
  <button type="button" class="hub-link win-model-trigger" aria-haspopup="dialog"
    :aria-label="'选择 Windows 模型：' + (model || '未指定')" :title="model || '选择模型'"
    :disabled="disabled" @click="open">
    <span>{{ saving ? '切换中…' : model || '选择模型' }}</span>
    <IconTablerChevronDown aria-hidden="true" />
  </button>
  <dialog ref="dialog" class="windows-folder win-model-dialog hub-main" aria-labelledby="win-model-heading"
    @close="cancel" @keydown.stop>
    <header>
      <div><h2 id="win-model-heading">选择模型</h2><small>{{ host.name }} · 仅当前对话</small></div>
      <button type="button" class="hub-link" aria-label="关闭模型列表" @click="dialog?.close()">✕</button>
    </header>
    <input v-if="options.length > 8" v-model="search" type="search" aria-label="搜索模型" placeholder="搜索模型" />
    <p v-if="loading" role="status">正在读取 Windows 模型…</p>
    <template v-else-if="error || !options.length">
      <p role="alert">{{ error || 'Windows 没有返回可选模型。' }}</p>
      <button type="button" class="hub-link" @click="load">重新加载</button>
    </template>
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
import type { WindowsModels } from '../../shared/windows'
import { describe, hub, scopeOf } from './client'
import IconTablerChevronDown from '../icons/IconTablerChevronDown.vue'

const props = defineProps<{ host: Host; threadId: string; model: string; disabled: boolean; saving: boolean }>()
const emit = defineEmits<{ select: [model: string]; current: [model: string] }>()
const dialog = ref<HTMLDialogElement>()
const options = ref<WindowsModels['models']>([])
const loading = ref(false), error = ref(''), search = ref('')
const filtered = computed(() => {
  const query = search.value.toLowerCase().trim()
  return options.value.filter(m => (m.label + ' ' + m.id).toLowerCase().includes(query))
})
let request: AbortController | undefined
function cancel() { request?.abort() }
function open() {
  if (props.disabled) return
  search.value = ''
  dialog.value?.showModal()
  void load()
}
async function load() {
  cancel()
  const controller = request = new AbortController()
  const previous = props.model
  loading.value = true
  options.value = []
  error.value = ''
  try {
    const data = await hub<WindowsModels>('windowsModels', { ...scopeOf(props.host), threadId: props.threadId }, controller.signal)
    if (controller.signal.aborted) return
    options.value = data.models
    if (data.current && previous === props.model) emit('current', data.current)
  } catch (err) {
    if (!controller.signal.aborted) error.value = describe(err)
  } finally { if (!controller.signal.aborted) loading.value = false }
}
function choose(id: string) {
  if (props.disabled) return
  dialog.value?.close()
  if (id !== props.model) emit('select', id)
}
watch(() => props.disabled, disabled => { if (disabled) dialog.value?.close() })
onUnmounted(cancel)
</script>
