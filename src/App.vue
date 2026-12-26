<template>
  <OrdinaryPair v-if="ready && (identityOnly || route.name === 'windows-view')" :isolated="identityOnly" />
  <KeepAlive v-else-if="ready" exclude="HubWorkspace">
    <component :is="workspace" :key="tool" />
  </KeepAlive>
  <div v-else class="workspace-loading" role="status">正在打开工作台…</div>
</template>

<script setup lang="ts">
import { computed, defineAsyncComponent, onMounted, onUnmounted, ref, watch } from 'vue'
import { useRoute, useRouter } from 'vue-router'
import { rememberWorkspaceRoute } from './composables/workspaceNavigation'

const CodexWorkspace = defineAsyncComponent(() => import('./CodexWorkspace.vue'))
const HubWorkspace = defineAsyncComponent(() => import('./components/hosts/HubWorkspace.vue'))
const OrdinaryPair = defineAsyncComponent(() => import('./components/hosts/OrdinaryPair.vue'))
const identityOnly = !!document.querySelector('meta[name="hub-identity-only"]')
const DshWorkspace = defineAsyncComponent(() => import('./components/workspace/DshWorkspace.vue'))
const route = useRoute(), router = useRouter(), ready = ref(false)
const tool = computed(() => route.name === 'hosts' && !String(route.params.hostId || '').startsWith('win-')
  ? 'hosts' : String(route.name).startsWith('dsh') ? 'dsh' : 'codex')
const workspace = computed(() => tool.value === 'hosts' ? HubWorkspace : tool.value === 'dsh' ? DshWorkspace : CodexWorkspace)
const media = window.matchMedia('(prefers-color-scheme: dark)')
function applyTheme() {
  const preference = localStorage.getItem('codex-web-local.dark-mode.v1') || 'system'
  document.documentElement.classList.toggle('dark', preference === 'dark' || preference === 'system' && media.matches)
}
applyTheme()
onMounted(async () => { await router.isReady(); ready.value = true; media.addEventListener('change', applyTheme); window.addEventListener('storage', applyTheme) })
onUnmounted(() => { media.removeEventListener('change', applyTheme); window.removeEventListener('storage', applyTheme) })
watch(() => route.fullPath, path => {
  if (ready.value && !identityOnly && route.name !== 'windows-view' && route.name !== 'hosts' && tool.value !== 'hosts') rememberWorkspaceRoute(tool.value, path)
})
</script>
