<template>
  <dialog ref="dialog" class="windows-folder hub-main" aria-labelledby="win-folder-title" @cancel.prevent="close">
    <header>
      <h2 id="win-folder-title">在 {{ node.host.name }} 新建对话</h2>
      <button class="hub-link" aria-label="关闭" :disabled="node.creating" @click="close">✕</button>
    </header>
    <form @submit.prevent="browse(input)">
      <button type="button" class="hub-link" :disabled="!folder?.parent || busy" @click="browse(folder!.parent!)">上级</button>
      <input v-model="input" aria-label="Windows 文件夹路径" :disabled="busy" placeholder="D:\项目" spellcheck="false" />
      <button class="hub-link" :disabled="busy">前往</button>
    </form>
    <div class="win-drives">
      <button class="hub-link" :disabled="busy" @click="browse('~')">主目录</button>
      <button v-for="drive in drives" :key="drive" class="hub-link" :disabled="busy" @click="browse(drive)">{{ drive }}</button>
    </div>
    <div class="win-folders">
      <p v-if="loading">正在读取目录…</p>
      <p v-else-if="error" role="alert">{{ error }}</p>
      <template v-else-if="folder">
        <button v-for="entry in folder.entries" :key="entry.path" class="hub-link" :disabled="busy" @click="browse(entry.path)">
          <span>{{ entry.name }}</span><small v-if="entry.git">Git</small> ›
        </button>
        <p v-if="!folder.entries.length">没有可见子目录</p>
        <p v-if="folder.truncated">目录较多，可在上方直接输入完整路径。</p>
      </template>
    </div>
    <p v-if="node.createError" role="alert">{{ node.createError }}</p>
    <footer>
      <small>{{ folder?.path || '选择 Windows 上已存在的本地目录' }}</small>
      <button class="agent-create" :disabled="busy || !folder || input !== folder.path" @click="$emit('create', folder!.path)">
        {{ node.creating ? '创建中…' : '在此新建对话' }}
      </button>
    </footer>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from 'vue'
import type { WindowsNode } from './catalog'
import { describe, hub, scopeOf } from './client'
import { localDrivePath, type WindowsFolders } from '../../shared/windows'

const props = defineProps<{ node: WindowsNode }>()
const emit = defineEmits<{ close: []; create: [cwd: string] }>()
const dialog = ref<HTMLDialogElement>()
const folder = ref<WindowsFolders>()
const input = ref(''), loading = ref(false), error = ref('')
const busy = computed(() => loading.value || props.node.creating)
const abort = new AbortController()
const drives = computed(() => [...new Set([folder.value?.path, ...props.node.threads.map(t => t.cwd)]
  .map(p => localDrivePath(p || '').slice(0, 3).toUpperCase()).filter(Boolean))].sort())

function close() {
  if (!props.node.creating) emit('close')
}
async function browse(path: string) {
  if (busy.value) return
  loading.value = true
  error.value = ''
  try {
    folder.value = await hub<WindowsFolders>('folders', { ...scopeOf(props.node.host), path: path.trim() }, abort.signal)
    input.value = folder.value.path
  } catch (err) {
    folder.value = undefined
    error.value = describe(err)
  } finally { loading.value = false }
}
onMounted(() => { dialog.value?.showModal(); void browse('~') })
onUnmounted(() => abort.abort())
</script>
