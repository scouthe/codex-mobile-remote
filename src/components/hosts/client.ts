import type { Host } from '../../shared/hub'
export class HubFailure extends Error {}
export type UnknownAction = { id: string; hostId: string; deviceId: string; threadId: string; operation: string; at: number; awaitingReceipt?: boolean }
export type Registry = { hosts: Host[]; unknown: UnknownAction[] }

export async function hub<T>(op: string, data: object = {}, signal?: AbortSignal): Promise<T> {
  const write = ['pair','create','createWindows','windowsSpeed','windowsModel','windowsEffort','interrupt','message','reply'].includes(op)
  try {
    const res = await fetch('/hub-api/call', {
      method: 'POST', signal, cache: 'no-store', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...data, op }),
    })
    const result = await res.json()
    if (!res.ok) throw new HubFailure(result.error)
    return result
  } catch (err) {
    if (err instanceof HubFailure) throw err
    throw new HubFailure(write ? 'RESULT_UNKNOWN' : 'OFFLINE')
  }
}

export function requestId() {
  const bytes = crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6] & 15) | 64
  bytes[8] = (bytes[8] & 63) | 128
  return Array.from(bytes, (v,i) => ([4,6,8,10].includes(i) ? '-' : '') + v.toString(16).padStart(2,'0')).join('')
}

export function scopeOf(host: Host) {
  return { hostId: host.hostId, deviceId: host.deviceId, instanceEpoch: host.instanceEpoch! }
}

export const stateLabels = {
  online: '在线', offline: '离线', suspended: '严格模式已关闭', disconnected: '未连接', revoked: '授权已撤销', untrusted: '身份验证失败',
}

const errors: Record<string, string> = {
  INVALID_DIRECTORY: '请选择 Windows 本地磁盘上的有效文件夹。',
  REQUEST_IN_PROGRESS: '上一次操作尚未完成，请稍候。',
  MODEL_LIST_UNAVAILABLE: '无法读取 Windows 模型列表，请刷新后再试。',
  MODEL_NOT_AVAILABLE: 'Windows 已不再提供该模型，请重新打开模型列表。',
  MODEL_CHANGED: 'Windows 当前模型已变化，请核对后重新选择思考强度。',
  EFFORT_NOT_AVAILABLE: '当前 Windows 模型不支持该思考强度，请重新选择。',
  STANDARD_REQUIRED: '尚未确认标准速度，首条消息未发送。请先切换到标准速度。',
  IDENTITY_MISMATCH: 'Windows 设备身份或网络通道改变，请重新核验。',
  READ_REJECTED: 'Windows 无法读取该会话或队列，请刷新后再试。',
  PASSWORD_REQUIRED: '请先为 5900 设置 Web 密码，再使用远程电脑。',
  LOGIN_REQUIRED: '请重新登录 Codex Remote。',
  INVALID_PAIR_LINK: '请粘贴完整的 Hub 专用局域网或 Tailscale 配对链接，包含主机 ID、配对码和证书指纹。',
  PAIR_REJECTED: '配对码无效或已过期，请在 Windows 重新生成。',
  INVALID_BINDING: '对端不支持 Hub V1，请检查 Windows 版本并撤销意外登记。',
  BINDING_MISMATCH: '主机或设备身份不一致，已停止连接。请在 Windows 核对配对记录。',
  CERTIFICATE_MISMATCH: '证书指纹不匹配，已停止连接。请在 Windows 核验证书。',
  ALREADY_PAIRED: '这台电脑已配对或正在连接。',
  DESKTOP_ONLY_REQUIRED: '请在 Windows 开启“仅使用官方 Desktop”。',
  DESKTOP_DISCONNECTED: '原连接已失效，请重新连接并核对会话。',
  DEVICE_REVOKED: 'Windows 已撤销授权，请重新配对。',
  THREAD_BUSY: '任务正在执行，请等待或排队。',
  THREAD_NOT_RUNNING: '当前没有正在执行的任务。',
  TURN_MISMATCH: '目标轮次已变化，操作未执行，请核对最新内容。',
  STALE_APPROVAL: '请求已失效，请查看最新会话。',
  PERMISSION_DENIED: '设备权限不足，请在 Windows 核对授权。',
  UNSUPPORTED_CAPABILITY: '当前 Windows 端无法安全执行此操作。',
  RESULT_UNKNOWN: '结果未知，请先在 Windows 核对执行情况。系统不会自动重发。',
  DUPLICATE_ACTION: '此操作已提交，请先核对执行状态。',
  INVALID_REQUEST: '请求格式无效或内容过大。',
}
export function describe(err: unknown) {
  return err instanceof HubFailure && errors[err.message] || '无法连接，请检查网络、Windows 上的 Codex++ 和官方 Desktop。'
}

export function roleName(role: Host['role']) {
  return { view: '只读', message: '可发消息', full: '完全控制' }[role]
}
