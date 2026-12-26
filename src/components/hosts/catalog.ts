import { computed, onActivated, onDeactivated, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute } from 'vue-router'
import type { Host, Page } from '../../shared/hub'
import { directoryKey, type CreatedWindowsThread } from '../../shared/windows'
import { clearAndroidConversationCache } from '../../cache/androidConversationCache'
import { describe, hub, HubFailure, requestId, scopeOf, type Registry } from './client'
import { workspaceTitleOf } from './workspacePath'

// The mobile drawer unmounts on close. Keep manual choices with each host instead.
export function createWindowsFolds() {
  return { collapsed: false, openByPath: new Map<string, boolean>() }
}

export type WindowsNode = {
  host: Host
  folds: ReturnType<typeof createWindowsFolds>
  creating?: boolean
  createError?: string
  unconfirmed?: { id: string; threadId: string }
  created?: CreatedWindowsThread & { cwd: string; waiting: boolean }
  threads: Page['threads']
  busy: boolean
  loading: boolean
  cursor: string
  error: string
}

export function directoryGroups(threads: Page['threads'], search: string) {
  const paths = new Map<string, { key: string; path: string; title: string; rows: Page['threads'] }>()
  const term = search.trim().toLowerCase()
  for (const item of threads) {
    const path = item.cwd || ''
    if (term && ![item.title, item.preview, path].some(v => v?.toLowerCase().includes(term))) continue
    const key = directoryKey(path)
    let group = paths.get(key)
    if (!group) {
      group = { key, path, title: workspaceTitleOf(path) || path || '其他对话', rows: [] }
      paths.set(key, group)
    }
    group.rows.push(item)
  }
  return [...paths.values()]
}

const blocked = new Set(['DEVICE_REVOKED','IDENTITY_MISMATCH','CERTIFICATE_MISMATCH','UNTRUSTED_ENDPOINT','HOST_NOT_FOUND','PASSWORD_REQUIRED','LOGIN_REQUIRED'])

export function useWindowsCatalog() {
  const route = useRoute()
  const remote = computed(() => route.name === 'hosts' && String(route.params.hostId || '').startsWith('win-'))
  const hosts = ref<WindowsNode[]>([])
  const selected = computed(() => remote.value ? hosts.value.find(n => n.host.hostId === route.params.hostId) : undefined)
  const unknown = ref<Registry['unknown']>([])
  const catalogError = ref('')
  const filter = ref('all')
  const active = new Map<string, AbortController>()
  const retry = new Map<string, number>()
  const attempts = new Map<string, number>()
  let controller: AbortController | undefined

  function stop(id: string) {
    active.get(id)?.abort()
    active.delete(id)
    window.clearTimeout(retry.get(id))
    retry.delete(id)
  }

  function lost(node: WindowsNode, err: unknown) {
    const { hostId, deviceId } = node.host
    if (!active.has(hostId)) return
    stop(hostId)
    node.busy = node.loading = false
    node.error = describe(err)
    const code = err instanceof HubFailure ? err.message : ''
    node.host = { ...node.host, state: 'offline', instanceEpoch: null }
    if (blocked.has(code)) {
      node.threads = []
      node.created = undefined
      node.host.state = code === 'DEVICE_REVOKED' ? 'revoked' : 'untrusted'
      void clearAndroidConversationCache([hostId, deviceId])
      return
    }
    const wait = attempts.get(hostId) ?? 1000
    attempts.set(hostId, Math.min(wait * 2, 30000))
    retry.set(hostId, window.setTimeout(() => void connect(node), wait))
  }

  async function load(node: WindowsNode, more = false) {
    const signal = active.get(node.host.hostId)?.signal
    if (!signal || node.loading || node.host.state !== 'online') return
    node.loading = true
    const cursor = more ? node.cursor : ''
    try {
      const page = await hub<Page>('listThreads', { ...scopeOf(node.host), cursor }, signal)
      if (signal.aborted) return
      // A change notification refreshes the head, not the pages already scrolled past.
      const old = node.threads
      const retainTail = !more && node.cursor !== '' && old.length > page.threads.length
      const rows = more ? [...old, ...page.threads] : retainTail
        ? [...page.threads, ...old.filter(t => !page.threads.some(h => h.id === t.id))] : page.threads
      const recent = node.created
      if (recent?.waiting) {
        if (rows.some(r => r.id === recent.threadId)) recent.waiting = false
        else rows.unshift({ id: recent.threadId, cwd: recent.cwd, title: '远程会话' })
      }
      node.threads = [...new Map(rows.map(r => [r.id,r])).values()]
      if (!retainTail) node.cursor = page.nextCursor !== cursor ? page.nextCursor || '' : ''
    } catch (e) { if (!signal.aborted) lost(node, e) }
    finally { if (!signal.aborted) node.loading = false }
  }

  function pendingCreation(node: WindowsNode) {
    return unknown.value.find(a => a.operation === 'create' && a.hostId === node.host.hostId &&
      a.deviceId === node.host.deviceId) ?? node.unconfirmed
  }

  async function confirmCreation(node: WindowsNode, id: string) {
    const { hostId } = node.host
    try {
      await hub('acknowledge', { hostId, id })
      unknown.value = unknown.value.filter(a => a.hostId !== hostId || a.id !== id)
      node.unconfirmed = undefined
      node.createError = ''
      return true
    } catch (err) {
      node.createError = describe(err)
      await refresh()
      return false
    }
  }

  async function create(node: WindowsNode, cwd: string) {
    const { host } = node
    if (node.creating || pendingCreation(node) || host.role === 'view' || host.state !== 'online') return
    const id = requestId()
    node.creating = true
    node.createError = ''
    try {
      const row = await hub<CreatedWindowsThread>('createWindows', { ...scopeOf(host), cwd, clientRequestId: id })
      if (!hosts.value.includes(node) || node.host.instanceEpoch !== host.instanceEpoch) return
      node.created = { ...row, cwd, waiting: true }
      if (!node.threads.some(t => t.id === row.threadId)) {
        node.threads.unshift({ id: row.threadId, cwd, title: '远程会话' })
      }
      void load(node)
      node.unconfirmed = { id, threadId: row.threadId }
      await confirmCreation(node, id)
      return row.threadId
    } catch (err) {
      node.createError = describe(err)
      if (err instanceof HubFailure && ['RESULT_UNKNOWN', 'DUPLICATE_ACTION', 'REQUEST_IN_PROGRESS'].includes(err.message)) {
        // Lock before attempting the read: the phone may still be offline.
        node.unconfirmed = { id, threadId: '' }
        await refresh()
      }
    } finally { node.creating = false }
  }

  async function connect(node: WindowsNode) {
    const { hostId } = node.host
    stop(hostId)
    const session = new AbortController()
    active.set(hostId, session)
    const signal = session.signal
    node.error = ''
    node.loading = false
    node.busy = true
    try {
      const host = await hub<Host>('connect', { hostId }, signal)
      if (signal.aborted) return
      node.host = host
      node.busy = false
      let since = ''
      while (!signal.aborted) {
        const event = await hub<{changed:boolean;cursor:string}>('changes', { ...scopeOf(host), since }, signal)
        if (signal.aborted) return
        if (!since || event.changed) await load(node)
        if (since) attempts.delete(hostId)
        since = event.cursor
      }
    } catch (e) { if (!signal.aborted) lost(node, e) }
  }

  async function refresh() {
    const signal = controller?.signal
    if (!signal) return
    try {
      const data = await hub<Registry>('list', {}, signal)
      if (signal.aborted) return
      catalogError.value = ''
      unknown.value = data.unknown
      const nodes = data.hosts.filter(h => h.protocol === 'ordinary')
      const retired = hosts.value.filter(n => !nodes.some(h => h.hostId === n.host.hostId))
      for (const { host } of retired) {
        stop(host.hostId)
        void clearAndroidConversationCache([host.hostId, host.deviceId])
      }
      hosts.value = nodes.map(host => hosts.value.find(n => n.host.hostId === host.hostId) ??
        { host, folds: createWindowsFolds(), threads: [], error: '', cursor: '', loading: false, busy: false })
      for (const node of hosts.value) {
        const id = node.host.hostId
        if (!active.has(id) && !retry.has(id)) void connect(node)
      }
    } catch (err) { if (!signal.aborted) catalogError.value = describe(err) }
  }

  function start() {
    if (controller) return
    controller = new AbortController()
    void refresh()
  }
  function close() {
    controller?.abort()
    controller = undefined
    for (const node of hosts.value) stop(node.host.hostId)
  }
  async function acknowledge(hostId: string, id: string) {
    try { await hub('acknowledge', { hostId, id }); await refresh() }
    catch (err) { catalogError.value = describe(err) }
  }
  watch(() => route.fullPath, () => {
    if (filter.value !== 'all') filter.value = remote.value ? String(route.params.hostId) : 'local'
  })
  onMounted(start)
  onActivated(start)
  onDeactivated(close)
  onUnmounted(close)
  return { hosts, selected, remote, filter, catalogError, unknown, connect, lost, load, refresh, acknowledge, create,
    pendingCreation, confirmCreation }
}
