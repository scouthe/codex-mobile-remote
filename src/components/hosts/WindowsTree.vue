<template>
  <section class="windows-tree">
    <div class="windows-caption">
      <button class="windows-name" :aria-expanded="!folds.collapsed" @click="folds.collapsed = !folds.collapsed">
        <span>{{ folds.collapsed ? '›' : '⌄' }}</span>
        <i class="hub-dot" :class="{ online: online }"></i>
        <strong>{{ node.host.name }}</strong>
      </button>
      <button class="windows-status" :disabled="node.busy" title="刷新连接和权限" @click="$emit('connect')">
        {{ node.busy ? '连接中' : online ? roleName(node.host.role) : '重连' }} ↻
      </button>
    </div>
    <template v-if="!folds.collapsed">
      <div v-if="node.error" class="windows-empty">{{ node.error }}</div>
      <div v-else-if="!groups.length" class="windows-empty">{{ node.loading || node.busy ? '加载会话…' : search ? '没有匹配的对话' : '暂无对话' }}</div>
      <details v-for="(group,index) in groups" :key="group.key" :open="isOpen(group, index)">
        <summary :title="group.path" @click.prevent="folds.openByPath.set(group.key, !isOpen(group, index))">
          <span>{{ group.title }}</span><small>{{ group.rows.length }}</small>
        </summary>
        <button v-for="item in group.rows" :key="item.id" :title="item.title || item.preview || ''"
          :aria-current="item.id === activeId" :disabled="!online" @click="$emit('select', item.id)">
          <i v-if="['active','running','inProgress'].includes(item.status || '')" class="hub-dot online"></i>
          <span>{{ item.title || item.preview || '未命名对话' }}</span>
        </button>
      </details>
      <button v-if="node.cursor && online" class="windows-more" :disabled="node.loading" @click="$emit('more')">
        {{ node.loading ? '正在加载…' : '加载更多 Windows 对话' }}
      </button>
    </template>
  </section>
</template>

<script setup lang="ts">
import { computed, reactive } from 'vue'
import { createWindowsFolds, directoryGroups, type WindowsNode } from './catalog'
import { roleName } from './client'
const props = defineProps<{ node: WindowsNode; search: string; activeId: string }>()
defineEmits<{ select: [id:string]; more: []; connect: [] }>()
const online = computed(() => props.node.host.state === 'online')
const groups = computed(() => directoryGroups(props.node.threads, props.search))
// Search results expand temporarily without overwriting the normal tree.
const folds = computed(() => props.search.trim() ? reactive(createWindowsFolds()) : props.node.folds)

function isOpen(group: ReturnType<typeof directoryGroups>[number], index: number) {
  return folds.value.openByPath.get(group.key)
    ?? (!!props.search.trim() || index === 0 || group.rows.some(t => t.id === props.activeId))
}
</script>
