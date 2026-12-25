import type { Host, Pending } from './hub.js'

export function threadKey(host: Pick<Host, 'hostId' | 'deviceId'>, id: string) {
  return JSON.stringify([host.hostId, host.deviceId, id])
}
export function requestKey(host: Host, id: string, request: Pending) {
  return JSON.stringify([host.hostId, host.deviceId, host.instanceEpoch, id, typeof request.id, request.id])
}
