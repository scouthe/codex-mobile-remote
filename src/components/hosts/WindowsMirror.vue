<template>
  <dialog ref="dialog" class="win-mirror-dialog" :class="{ expanded }" aria-label="Codex 桌面镜像" @cancel.prevent="close" @keydown.stop>
    <section ref="panel" class="win-mirror" @fullscreenchange="expanded = !!documentFullscreen()">
      <header>
        <div>
          <strong>{{ host.name }}</strong>
          <small>{{ control ? '正在操作 · 更改会同步到电脑' : 'Codex 桌面镜像 · 仅查看' }}</small>
        </div>
        <button :disabled="switching || !live" :aria-pressed="control" @click="toggleControl">{{ control ? '停止操作' : '开启操作' }}</button>
        <button aria-label="关闭镜像" @click="close">✕</button>
      </header>
      <div ref="stage" class="win-stage" tabindex="0" aria-label="Codex 窗口画面" @contextmenu.prevent
        @pointerdown.prevent="down" @pointermove="move" @pointerup="up" @pointercancel="cancel" @wheel.prevent="wheel"
        @keydown="physicalKey">
        <canvas ref="canvas" v-show="live" :style="style" />
        <div v-if="message" class="win-status" role="status">
          {{ message }}
          <button v-if="failed" @click.stop="connect">重新连接</button>
        </div>
      </div>
      <form v-if="control" @submit.prevent="insert">
        <input v-model="text" aria-label="输入到 Windows" placeholder="先点远端输入框，再输入文字" maxlength="8192" autocomplete="off" />
        <button :disabled="!text">输入</button>
        <button type="button" aria-label="退格" @click="key('Backspace', 'Backspace', 8)">⌫</button>
        <button type="button" @click="key('Enter', 'Enter', 13)">回车</button>
      </form>
      <footer>
        <button aria-label="缩小" :disabled="zoom <= 1" @click="scale(1/1.4)">−</button>
        <button title="恢复适应窗口" @click="reset">{{ Math.round(zoom * 100) }}%</button>
        <button aria-label="放大" :disabled="zoom >= 6" @click="scale(1.4)">＋</button>
        <button :aria-pressed="rotated" @click="rotated = !rotated">{{ rotated ? '还原' : '横屏' }}</button>
        <button @click="fullscreen">{{ expanded ? '退出全屏' : '全屏' }}</button>
      </footer>
    </section>
  </dialog>
</template>

<script setup lang="ts">
import { onMounted, ref, watch } from 'vue'
import type { Host } from '../../shared/hub'
import { useWindowMirror } from './useWindowMirror'
import { useMirrorGestures } from './useMirrorGestures'

const props = defineProps<{ host: Host }>()
const emit = defineEmits<{ close: [] }>()
const dialog = ref<HTMLDialogElement>(), panel = ref<HTMLElement>(), stage = ref<HTMLElement>()
const canvas = ref<HTMLCanvasElement>()
const text = ref(''), expanded = ref(false)
const close = () => emit('close')
const mirror = useWindowMirror(props.host, canvas, close)
const { control, live, failed, message, switching, toggleControl, input, connect } = mirror
const { style, zoom, rotated, scale, reset, down, move, up, wheel, cancel } = useMirrorGestures(stage, mirror)
onMounted(() => dialog.value?.showModal())
watch(control, () => { text.value = '' })
function documentFullscreen() { return document.fullscreenElement === panel.value }
function fullscreen() {
  expanded.value = !expanded.value
  if (documentFullscreen()) void document.exitFullscreen().catch(() => {})
  else if (expanded.value && document.fullscreenEnabled) void panel.value?.requestFullscreen({ navigationUI: 'hide' }).catch(() => {})
}
function insert() {
  if (!text.value || switching.value) return
  input({ type: 'text', text: text.value })
  text.value = ''
}
function key(key: string, code: string, keyCode: number, modifiers = 0) {
  for (const event of ['rawKeyDown','keyUp'] as const) input({ type: 'key', event, key, code, keyCode, modifiers })
}
function physicalKey(e: KeyboardEvent) {
  if (!control.value || e.isComposing || e.key === 'Escape' || e.key === 'Tab') return
  e.preventDefault()
  if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) input({ type: 'text', text: e.key })
  else if (!['Control','Shift','Alt','Meta'].includes(e.key)) {
    key(e.key, e.code, e.keyCode, +e.altKey + 2 * +e.ctrlKey + 4 * +e.metaKey + 8 * +e.shiftKey)
  }
}
</script>
