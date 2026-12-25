<template>
  <main class="agent-workspace hub-main">
    <header class="identity-header">
      <button v-if="!isolated" class="hub-link" @click="$router.push('/hosts')">‹ 我的电脑</button>
      <span v-else>Codex Remote　/　设备管理</span>
      <span>仅核验身份</span>
    </header>
    <section class="hub-overview">
      <div class="hub-label">WINDOWS · CODEX++ 2.9.19</div>
      <h2>连接普通设备</h2>
      <p>在 Windows 的远程控制中添加设备，权限选「只能查看」，再复制局域网 HTTPS 配对链接。链接 5 分钟内有效，只能用一次。</p>
      <div v-if="notice" :role="error ? 'alert' : 'status'" :class="error ? 'agent-notice' : 'agent-connection-status'">{{ notice }}</div>
      <div v-for="row in devices" :key="row.deviceId" class="hub-device">
        <div class="hub-card">
          <span>{{ row.name }}<small>{{ row.origin }} · {{ row.connection === 'lan' ? '局域网' : 'Tailscale' }}</small>
            <small>{{ row.verifiedAt ? '上次核验：' + new Date(row.verifiedAt).toLocaleString() : '已保存，尚未重新核验' }}</small>
          </span>
          <span>只读 · view</span>
        </div>
        <div class="hub-edit">
          <button :disabled="busy" @click="act('verify', row.deviceId)">重新核验</button>
          <button :disabled="busy" @click="remove(row.deviceId)">移除</button>
        </div>
      </div>
      <form class="hub-pair" @submit.prevent="act('pair')">
        <label>普通设备配对链接
          <input v-model="link" type="password" autocomplete="new-password" required maxlength="4096"
            :disabled="busy || !trusted" placeholder="https://…:57361/#pair=…&amp;fp=…" />
        </label>
        <button class="agent-create" :disabled="busy || !trusted || !link.trim()">{{ busy ? '核验中…' : '配对并核验身份' }}</button>
        <p v-if="!trusted" role="alert">请使用可信 HTTPS 页面录入配对链接。</p>
        <p>普通版不保证单实例。此入口只核对设备和权限，不读取会话、不订阅消息，也不会发送指令。请勿将配对链接发到聊天中。</p>
      </form>
    </section>
  </main>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { describe, HubFailure } from './client'

defineProps<{ isolated: boolean }>()
type Device = { deviceId: string; name: string; origin: string; connection: string; verifiedAt: number | null }
const devices = ref<Device[]>([])
const busy = ref(false), link = ref(''), notice = ref(''), error = ref(false)
const trusted = location.protocol === 'https:' || ['localhost', '127.0.0.1'].includes(location.hostname)
const reasons: Record<string, string> = {
  INVALID_PAIR_LINK: '需要普通版完整的局域网配对链接，包含 pair 和 fp。请勿使用主令牌或 Hub V1 链接。',
  VIEW_REQUIRED: '未收到普通只读设备凭据。请在 Windows 撤销刚登记的设备，重新选择「只能查看」。',
  IDENTITY_MISMATCH: '设备身份、连接类型或权限已改变，已停止核验。请在 Windows 检查并撤销旧授权。',
  PAIR_NOT_VERIFIED: 'Windows 可能已经登记设备，但身份核验未通过。请撤销此次登记后再试。',
  RESULT_UNKNOWN: '未确认配对结果，不会重发。请先在 Windows 检查是否已有设备登记。',
}

async function act(op: 'list'|'pair'|'verify'|'remove', deviceId?: string) {
  if (busy.value || !trusted) return
  busy.value = true
  error.value = false
  notice.value = ''
  try {
    const body = JSON.stringify(op === 'pair' ? { op, link: link.value.trim() } : { op, deviceId })
    link.value = ''
    const res = await fetch('/hub-api/ordinary', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, cache: 'no-store', body,
    })
    const result = await res.json()
    if (!res.ok) throw new HubFailure(result.error)
    devices.value = result
    notice.value = op === 'list' ? '' : op === 'remove' ? '本地绑定已移除。' : '身份核验通过 · 只能查看。未读取会话。'
  } catch (e) {
    error.value = true
    if (e instanceof HubFailure && ['IDENTITY_MISMATCH','DEVICE_REVOKED'].includes(e.message)) {
      devices.value = devices.value.filter(d => d.deviceId !== deviceId)
    }
    notice.value = e instanceof HubFailure ? reasons[e.message] || describe(e) : op === 'pair' ? reasons.RESULT_UNKNOWN : describe(e)
  } finally { busy.value = false }
}
function remove(id: string) {
  if (confirm('仅移除 Ubuntu 端的配对记录。请另在 Windows 撤销设备。')) void act('remove', id)
}
onMounted(() => act('list'))
</script>
<style scoped>
.identity-header { display:flex; justify-content:space-between; align-items:center; padding: max(14px,env(safe-area-inset-top)) 18px 14px; border-bottom:1px solid var(--hub-line); font-size:13px; }
.hub-pair p { margin-top:18px; }
</style>
