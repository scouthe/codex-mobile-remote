import type { ReasoningEffort } from '../types/codex.js'

// The ordinary Windows adapter accepts local drive paths only, never UNC/device paths.
export function localDrivePath(value: string) {
  const path = value.replace(/^\\\\\?\\(?=[A-Za-z]:\\)/, '').replace(/\//g, '\\')
  if (path.length > 32767 || !/^[A-Za-z]:\\/.test(path) || /[\x00-\x1f:*?"<>|]/.test(path.slice(2))) return ''
  const parts = path.slice(3).split('\\').filter(Boolean)
  if (parts.some(part => /[. ]$/.test(part))) return ''
  return path.slice(0, 3) + parts.join('\\')
}

export function directoryKey(path: string) {
  return (localDrivePath(path) || path).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

export type WindowsFolders = {
  path: string
  parent: string | null
  entries: Array<{ path: string; name: string; git: boolean }>
  truncated: boolean
}

export type WindowsSpeed = 'standard' | 'fast'
export type CreatedWindowsThread = { threadId: string; speed: WindowsSpeed | null }

export type WindowsModels = {
  models: Array<{ id: string; label: string; efforts: ReasoningEffort[]; defaultEffort: ReasoningEffort | null }>
  current: string | null
  effort: ReasoningEffort | null
}

export type WindowsModelChange = { model: string; effort?: ReasoningEffort | null }
export type WindowsModelState = WindowsModelChange & { serviceTier?: string | null }

export function windowsModelOf(view: { model?: string | null; controls?: { model?: string | null } | null }) {
  return view.controls?.model || view.model || null
}

// Missing or unfamiliar tiers are not proof of standard speed.
export function windowsSpeedOf(tier: unknown): WindowsSpeed | null {
  if (tier === null || tier === 'standard') return 'standard'
  if (tier === 'fast' || tier === 'priority') return 'fast'
  return null
}
