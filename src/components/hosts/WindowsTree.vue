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
      <div v-if="online && node.host.role !== 'view'" class="windows-actions">
        <button v-if="node.host.role === 'full'" :disabled="node.busy" type="button" @click="$emit('mirror')">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
            <rect x="2" y="4" width="20" height="13" rx="2"/><path d="M12 17v4m-5 0h10"/>
          </svg>桌面镜像
        </button>
        <button type="button" :disabled="locked" @click="$emit('browse')">
          <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
            <path d="M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v10H3Z M12 10v6m-3-3h6"/>
          </svg>{{ node.creating ? '创建中…' : '选择文件夹新建' }}
        </button>
      </div>
      <div v-if="unknown" class="windows-empty" role="alert">
        {{ unknown.threadId ? '上次新建已成功。' : '新建结果未知，请先在 Windows 核对。' }}
        <button :disabled="node.creating" @click="$emit('acknowledge', unknown.id)">{{ unknown.threadId ? '打开已创建的对话' : '已核对' }}</button>
      </div>
      <div v-else-if="node.createError" class="windows-empty" role="alert">{{ node.createError }}</div>
      <div v-if="node.error" class="windows-empty">{{ node.error }}</div>
      <div v-else-if="!groups.length" class="windows-empty">{{ node.loading || node.busy ? '加载会话…' : search ? '没有匹配的对话' : '暂无对话' }}</div>
      <div v-for="(group,index) in groups" :key="group.key" class="windows-group">
      <details :open="isOpen(group, index)">
        <summary :title="group.path" @click.prevent="folds.openByPath.set(group.key, !isOpen(group, index))">
          <span>{{ group.title }}</span><small>{{ group.rows.length }}</small>
        </summary>
        <button v-for="item in group.rows" :key="item.id" :title="item.title || item.preview || ''"
          :aria-current="item.id === activeId" :disabled="!online" @click="$emit('select', item.id)">
          <i v-if="['active','running','inProgress'].includes(item.status || '')" class="hub-dot online"></i>
          <span>{{ item.title || item.preview || '未命名对话' }}</span>
        </button>
      </details>
      <button v-if="online && node.host.role !== 'view' && localDrivePath(group.path)" class="windows-add" type="button"
        :disabled="locked" :title="'在 ' + group.path + ' 新建对话'" :aria-label="'在 ' + group.title + ' 新建对话'"
        @click="$emit('create', group.path)">＋</button>
      </div>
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
import { localDrivePath } from '../../shared/windows'
const props = defineProps<{ node: WindowsNode; search: string; activeId: string; unknown?: WindowsNode['unconfirmed'] }>()
defineEmits<{ select: [id:string]; more: []; connect: []; browse: []; create: [path:string]; acknowledge: [id:string]; mirror: [] }>()
const locked = computed(() => props.node.busy || props.node.creating || !!props.unknown)
const online = computed(() => props.node.host.state === 'online')
const groups = computed(() => directoryGroups(props.node.threads, props.search))
// Search results expand temporarily without overwriting the normal tree.
const folds = computed(() => props.search.trim() ? reactive(createWindowsFolds()) : props.node.folds)

function isOpen(group: ReturnType<typeof directoryGroups>[number], index: number) {
  return folds.value.openByPath.get(group.key)
    ?? (!!props.search.trim() || index === 0 || group.rows.some(t => t.id === props.activeId))
}
</script>
