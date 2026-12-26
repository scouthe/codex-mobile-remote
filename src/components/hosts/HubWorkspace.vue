<template>
  <DesktopLayout :is-sidebar-collapsed="isMobile && !drawer" @close-sidebar="drawer = false">
    <template #sidebar>
      <aside class="agent-sidebar hub-side">
        <button class="hub-home" @click="local">‹　返回本机 Codex</button>
        <button class="hub-heading" @click="manage"><strong>我的电脑</strong><span>管理　＋</span></button>
        <div class="hub-hosts">
          <button v-for="row in registry.hosts" :key="row.hostId" :aria-current="row.hostId === hostId"
            @click="openHost(row.hostId)">
            <i class="hub-dot" :class="{ online: row.state === 'online' }"></i>
            <span>{{ row.name }}</span><small>{{ stateLabels[row.state] }}</small>
          </button>
        </div>
        <div v-if="host && ready" class="agent-thread-list">
          <button v-if="projects.length" class="agent-load-more" @click="pickProject">＋ 新对话</button>
          <div v-for="group in groups" :key="group.path" class="agent-project-group">
            <h2 :title="group.path">{{ group.title }}</h2>
            <div v-for="row in group.threads" :key="row.id" class="agent-thread-row" :class="{ 'is-selected': row.id === id }">
              <button @click="openThread(row.id)"><span>{{ row.title || row.preview || '未命名对话' }}</span>
                <i v-if="row.status === 'active'" class="agent-working-dot"></i>
              </button>
            </div>
          </div>
          <button v-if="nextCursor" class="agent-load-more" :disabled="loading" @click="load(true)">加载更多对话</button>
        </div>
      </aside>
    </template>
    <template #content>
      <section class="agent-workspace hub-main">
        <ContentHeader :title="host?.name || '我的电脑'">
          <template #leading>
            <button v-if="isMobile" class="agent-header-button" aria-label="电脑与会话" @click="drawer = true">
              <IconTablerLayoutSidebar class="icon-svg" />
            </button>
          </template>
          <template #actions>
            <button v-if="host" class="hub-link" @click="manage">管理电脑</button>
            <button v-else class="hub-link" @click="local">返回本机</button>
          </template>
        </ContentHeader>
        <div v-if="error" class="agent-notice" role="alert">{{ error }}</div>
        <div v-if="!hostId" class="hub-overview">
          <div class="hub-label">设备管理</div>
          <h2>选择一台电脑</h2>
          <p>在同一个窗口里继续不同电脑上的 Codex 对话。</p>
          <button class="hub-card" @click="local">
            <i class="hub-dot online"></i><span>本机 Ubuntu<small>本地工作区</small></span><span>打开 ›</span>
          </button>
          <div v-for="row in registry.hosts" :key="row.hostId" class="hub-device">
            <button class="hub-card" @click="openHost(row.hostId)">
              <i class="hub-dot" :class="{ online: row.state === 'online' }"></i>
              <span>{{ row.name }}<small>{{ row.protocol === 'ordinary' ? '普通版' : 'Hub V1' }} · {{ row.origin }}</small></span>
              <span>{{ stateLabels[row.state] }} ›</span>
            </button>
            <div class="hub-edit">
              <template v-if="editId === row.hostId">
                <input v-model="editName" maxlength="40" aria-label="修改电脑名称" @keyup.enter="rename(row)" />
                <button :disabled="!editName.trim()" @click="rename(row)">保存</button>
                <button @click="editId = ''">取消</button>
              </template>
              <template v-else>
                <button @click="editId = row.hostId; editName = row.name">重命名</button>
                <button @click="remove(row)">移除</button>
              </template>
            </div>
          </div>
          <form v-if="!locked" class="hub-pair" @submit.prevent="pair">
            <button class="agent-create" type="button" @click="router.push('/windows-view')">＋ 添加 Codex++ 普通版电脑</button>
            <h3 style="margin-top:24px">配对 Hub V1 定制版</h3>
            <p>在 Codex++ Hub V1 开启“仅使用官方 Desktop”，生成 Hub 专用配对链接。两台电脑需在同一局域网或 Tailscale 网络。</p>
            <label>电脑名称 <small>可选</small>
              <input v-model="name" placeholder="例如：书房工作站" maxlength="40" autocomplete="off" />
            </label>
            <label>配对链接
              <input v-model="link" type="password" autocomplete="new-password" required placeholder="粘贴完整的 https://…/#pair=… 链接" />
            </label>
            <button class="agent-create" :disabled="busy || !link.trim()">{{ busy ? '正在验证设备…' : '配对并连接' }}</button>
          </form>
        </div>
        <div v-else-if="!ready || !host" class="agent-start">
          <h2>{{ busy ? '正在连接…' : host ? stateLabels[host.state] : '未连接' }}</h2>
          <button v-if="!busy" class="agent-create" @click="connect">重新连接</button>
          <button class="hub-link" @click="local">返回本机</button>
        </div>
        <template v-else>
          <div v-for="action in unresolved" :key="action.id" class="agent-notice">
            {{ new Date(action.at).toLocaleString() }} · {{ action.operation }} 结果未知，请先核实。
            <button @click="acknowledge(action.id)">已核对</button>
          </div>
          <HostThread v-if="id" :key="threadKey(host,id) + host.instanceEpoch" :host="host" :id="id"
            @refresh="load(false)" @disconnected="lost" @uncertain="refreshRegistry" />
          <div v-else class="hub-overview">
            <div class="hub-label">Windows · {{ host.role }}</div>
            <h2>开始对话</h2>
            <p>{{ projects.length ? '选择 Windows 项目创建新对话，或从侧栏继续历史对话。' : '从侧栏选择已有会话。此连接暂未提供可新建对话的官方项目。' }}</p>
            <button v-if="isMobile" class="agent-create" @click="drawer = true">查看历史对话</button>
            <button v-for="project in projects" :key="project.id" class="hub-card" :disabled="creating" @click="create(project)">
              <span>{{ project.name }}<small>{{ project.cwd }}</small></span><span>＋</span>
            </button>
          </div>
        </template>
      </section>
    </template>
  </DesktopLayout>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import DesktopLayout from '../layout/DesktopLayout.vue'
import ContentHeader from '../content/ContentHeader.vue'
import IconTablerLayoutSidebar from '../icons/IconTablerLayoutSidebar.vue'
import HostThread from './HostThread.vue'
import { useMobile } from '../../composables/useMobile'
import { workspaceRoute } from '../../composables/workspaceNavigation'
import { clearAndroidConversationCache } from '../../cache/androidConversationCache'
import type { Host, Project, Page } from '../../shared/hub'
import { threadKey } from '../../shared/hubKeys'
import { describe, hub, scopeOf, stateLabels, type Registry } from './client'
import { workspaceTitleOf, isAbsoluteWorkspacePath } from './workspacePath'

const route = useRoute(), router = useRouter(), { isMobile } = useMobile()
const registry = ref<Registry>({ hosts: [], unknown: [] })
const hostId = computed(() => String(route.params.hostId || ''))
const id = computed(() => String(route.params.threadId || ''))
const host = computed(() => registry.value.hosts.find(h => h.hostId === hostId.value))
const unresolved = computed(() => registry.value.unknown.filter(a => a.hostId === hostId.value && a.deviceId === host.value?.deviceId))
const ready = ref(false), drawer = ref(false), locked = ref(false), busy = ref(false), creating = ref(false)
const error = ref(''), name = ref(''), link = ref(''), editId = ref(''), editName = ref('')
const projects = ref<Project[]>([]), threads = ref<Page['threads']>([])
const loading = ref(false), nextCursor = ref('')
const groups = computed(() => {
  const map = new Map<string, Page['threads']>()
  for (const row of threads.value) {
    const path = row.cwd || ''
    if (!map.has(path)) map.set(path, [])
    map.get(path)!.push(row)
  }
  return [...map].map(([path, threads]) => {
    const matches = projects.value.filter(p => p.cwd === path)
    return { path, threads, title: matches.length === 1 ? matches[0].name
      : isAbsoluteWorkspacePath(path) ? workspaceTitleOf(path) || path : '其他对话' }
  })
})

let cycle = new AbortController()
let timer: number | undefined
function reset() {
  cycle.abort()
  window.clearTimeout(timer)
  cycle = new AbortController()
  ready.value = loading.value = busy.value = creating.value = false
  projects.value = []
  threads.value = []
  nextCursor.value = error.value = ''
  return cycle.signal
}
function local() { void router.push(workspaceRoute('codex')) }
function manage() { drawer.value = false; void router.push('/hosts') }
function openHost(target: string) {
  drawer.value = false
  if (hostId.value === target && !ready.value) void connect()
  else void router.push('/hosts/' + target)
}
function pickProject() { openHost(hostId.value) }
function openThread(target: string) {
  drawer.value = false
  void router.push('/hosts/' + hostId.value + '/' + target)
}
async function refreshRegistry() {
  const { signal } = cycle
  try {
    const rows = await hub<Registry>('list', {}, signal)
    if (!signal.aborted) registry.value = rows
  } catch (err) {
    if (signal.aborted) return
    locked.value = err instanceof Error && err.message === 'PASSWORD_REQUIRED'
    error.value = describe(err)
  }
}
async function pair() {
  if (busy.value) return
  const { signal } = cycle
  busy.value = true
  error.value = ''
  const pairing = hub<Host>('pair', { name: name.value, link: link.value.trim() })
  link.value = ''
  try {
    const newHost = await pairing
    if (!signal.aborted) {
      name.value = ''
      registry.value.hosts = [...registry.value.hosts.filter(h => h.hostId !== newHost.hostId), newHost]
      openHost(newHost.hostId)
    }
  } catch (err) { if (!signal.aborted) error.value = describe(err) }
  finally { if (!signal.aborted) busy.value = false }
}
async function rename(row: Host) {
  if (!editName.value.trim()) return
  try {
    await hub('rename', { hostId: row.hostId, name: editName.value })
    editId.value = ''
    await refreshRegistry()
  } catch (err) { error.value = describe(err) }
}
async function remove(row: Host) {
  if (!window.confirm(`从本机移除“${row.name}”的配对及操作记录？不会删除 Windows 会话，请另在 Windows 撤销设备。`)) return
  try {
    await hub('remove', { hostId: row.hostId })
    await clearAndroidConversationCache([row.hostId, row.deviceId])
    await refreshRegistry()
  }
  catch (err) { error.value = describe(err) }
}
async function acknowledge(id: string) {
  try { await hub('acknowledge', { hostId: hostId.value, id }); await refreshRegistry() }
  catch (err) { error.value = describe(err) }
}
async function create(project: Project) {
  if (!host.value || creating.value) return
  const { signal } = cycle
  creating.value = true
  try {
    const row = await hub<{ threadId: string }>('create', { ...scopeOf(host.value), projectId: project.id })
    if (signal.aborted) return
    openThread(row.threadId)
    void load(false)
  } catch (err) { if (!signal.aborted) error.value = describe(err) }
  finally { if (!signal.aborted) creating.value = false }
}
async function load(more: boolean) {
  if (!host.value || loading.value || !ready.value) return
  const { signal } = cycle
  loading.value = true
  try {
    const page = await hub<Page>('listThreads', { ...scopeOf(host.value), cursor: more ? nextCursor.value : '' }, signal)
    if (signal.aborted) return
    const all = more ? [...threads.value, ...page.threads] : page.threads
    threads.value = [...new Map(all.map(row => [row.id, row])).values()]
    nextCursor.value = page.nextCursor || ''
  } catch (err) { if (!signal.aborted) error.value = describe(err) }
  finally { if (!signal.aborted) loading.value = false }
}

let backoff = 1000
function lost(err: unknown) {
  if (!hostId.value || cycle.signal.aborted || timer !== undefined) return
  reset()
  error.value = describe(err)
  void refreshRegistry()
  if (err instanceof Error && ['DEVICE_REVOKED','CERTIFICATE_MISMATCH','BINDING_MISMATCH',
    'PROTOCOL_MISMATCH','UNTRUSTED_ENDPOINT','DESKTOP_ONLY_REQUIRED','HOST_NOT_FOUND',
    'PASSWORD_REQUIRED','LOGIN_REQUIRED'].includes(err.message)) return
  timer = window.setTimeout(() => { void connect() }, backoff * (0.5 + Math.random() / 2))
  backoff = Math.min(30000, backoff * 2)
}
async function watchIndex(row: Host, signal: AbortSignal) {
  let since = ''
  while (!signal.aborted) {
    const result = await hub<{ changed: boolean; cursor: string }>('changes', { ...scopeOf(row), since }, signal)
    if (signal.aborted) return
    if (!since || result.changed) await load(false)
    if (since && !signal.aborted) backoff = 1000
    since = result.cursor
  }
}
async function connect() {
  const signal = reset()
  timer = undefined
  busy.value = true
  try {
    const row = await hub<Host>('connect', { hostId: hostId.value }, signal)
    if (signal.aborted) return
    registry.value.hosts = [...registry.value.hosts.filter(h => h.hostId !== row.hostId), row]
    busy.value = false
    if (row.state !== 'online') {
      if (row.state === 'offline') lost(new Error('DESKTOP_OFFLINE'))
      return
    }
    if (!row.features?.threads) { error.value = '此设备未开放会话功能。'; return }
    ready.value = true
    void watchIndex(row, signal).catch(err => { if (!signal.aborted) lost(err) })
    if (row.role !== 'view' && row.features.projects) {
      const list = await hub<Project[]>('projects', scopeOf(row), signal).catch(() => [])
      if (!signal.aborted) projects.value = list
    }
  } catch (err) { if (!signal.aborted) lost(err) }
}
watch(hostId, async value => {
  const signal = reset()
  timer = undefined
  document.title = '我的电脑 · Codex Remote'
  await refreshRegistry()
  if (value && !signal.aborted && !locked.value) await connect()
}, { immediate: true })
onUnmounted(() => { cycle.abort(); window.clearTimeout(timer) })
</script>
