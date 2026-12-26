import { onMounted, onUnmounted, ref, shallowRef, type Ref } from 'vue'
import type { Host } from '../../shared/hub'
import { scopeOf } from './client'
import type { MirrorMeta } from './mirrorGeometry'
import type { MirrorCommand, MirrorInput } from '../../server/multiHost/mirrorProtocol'

export function useWindowMirror(host: Host, canvas: Ref<HTMLCanvasElement | undefined>, close: () => void) {
  const live = ref(false), control = ref(false), switching = ref(false)
  const message = ref('正在连接 Codex 窗口…'), failed = ref(false)
  const image = shallowRef({ width: 1, height: 1 })
  const metadata = shallowRef<MirrorMeta>()
  let ws: WebSocket | undefined, timeout: number | undefined
  let ready = false, meta: MirrorMeta | undefined
  let queued: { data: Blob; meta: MirrorMeta } | undefined
  let drawing = false

  function send(payload: MirrorCommand) {
    if (ws?.readyState !== WebSocket.OPEN) return
    ws.send(JSON.stringify(payload))
  }
  function input(payload: MirrorInput) {
    if (!document.hidden && live.value && control.value && !switching.value) send(payload)
  }
  function toggleControl() {
    if (!live.value || switching.value) return
    switching.value = true
    send({ type: 'control', enabled: !control.value })
  }
  function resize() {
    if (!ready) return
    const side = Math.min(2560, Math.max(1280, Math.round(Math.max(innerWidth, innerHeight) * devicePixelRatio)))
    send({ type: 'start', width: side, height: side, acks: true, lowPower: false })
  }
  function stop(reason = '') {
    window.clearTimeout(timeout)
    ready = live.value = control.value = switching.value = false
    queued = meta = metadata.value = undefined
    ws?.close(1000, 'Mirror closed')
    ws = undefined
    if (canvas.value) canvas.value.width = 0
    failed.value = !!reason
    message.value = reason
  }
  async function draw(socket: WebSocket) {
    if (drawing) return
    drawing = true
    try {
      while (queued && socket === ws) {
        const next = queued
        queued = undefined
        const bitmap = await createImageBitmap(next.data)
        try {
          if (socket !== ws || !canvas.value) return
          const target = canvas.value
          if (target.width !== bitmap.width) target.width = bitmap.width
          if (target.height !== bitmap.height) target.height = bitmap.height
          const context = target.getContext('2d')
          if (!context) throw Error()
          context.drawImage(bitmap, 0, 0)
          image.value = { width: bitmap.width, height: bitmap.height }
          metadata.value = next.meta
          window.clearTimeout(timeout)
          live.value = true
          message.value = ''
          send({ type: 'frameAck' })
        } finally { bitmap.close() }
      }
    } catch { if (socket === ws) stop('画面解码失败，请更新浏览器后重试。') }
    finally {
      drawing = false
      if (ws && queued) void draw(ws)
    }
  }
  function connect() {
    if (ws || document.hidden) return
    failed.value = false
    message.value = '正在连接 Codex 窗口…'
    const url = new URL('/hub-api/mirror', location.href)
    url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
    url.search = new URLSearchParams(scopeOf(host)).toString()
    const socket = ws = new WebSocket(url)
    timeout = window.setTimeout(() => stop('未收到画面，请确认 Windows 的 Codex 窗口已打开。'), 20000)
    socket.onmessage = e => {
      if (ws !== socket) return
      if (e.data instanceof Blob) {
        if (!meta) return stop('缺少窗口尺寸，请重新连接。')
        if (queued) send({ type: 'frameAck' })
        queued = { data: e.data.slice(0, e.data.size, 'image/jpeg'), meta }
        void draw(socket)
        return
      }
      const event = JSON.parse(e.data)
      switch (event.type) {
        case 'ready': ready = true; resize(); break
        case 'meta': meta = event.meta; break
        case 'control': switching.value = false; control.value = event.enabled; break
        case 'visibility':
          if (!event.visible) stop('窗口不可见，已停止镜像。请恢复 Windows 窗口后重新连接。')
          break
        case 'warning': message.value = 'Windows 未接受该操作。'; break
        case 'error': stop('无法投屏，请从 Codex++ 启动并保持 Codex Desktop 打开。'); break
        case 'revoked': stop('镜像权限已撤销。'); break
        case 'closed': stop('Codex 窗口已关闭或刷新。')
      }
    }
    socket.onclose = e => {
      if (ws === socket) stop(e.code === 4009 ? '该电脑已有镜像连接，请先退出另一处镜像。'
        : '镜像已断开，请检查网络及完全控制权限。')
    }
  }
  function hide() { if (document.hidden) { stop(); close() } }
  onMounted(() => {
    document.addEventListener('visibilitychange', hide)
    window.addEventListener('pagehide', close)
    connect()
  })
  onUnmounted(() => {
    document.removeEventListener('visibilitychange', hide)
    window.removeEventListener('pagehide', close)
    stop()
  })
  return { image, metadata, live, control, switching, toggleControl, input, message, failed, connect }
}
