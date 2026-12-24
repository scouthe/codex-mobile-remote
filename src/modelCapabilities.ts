import { REASONING_EFFORTS, type ReasoningEffort } from './types/codex.js'

export type ModelCapabilities = {
  id: string
  efforts: ReasoningEffort[]
  defaultEffort: ReasoningEffort | ''
  images?: boolean
  fastTier?: string
}

export type ModelSettings = {
  model: string
  effort: ReasoningEffort | ''
  serviceTier?: string | null
}

export function normalizeReasoningEffort(value: unknown): ReasoningEffort | '' {
  return REASONING_EFFORTS.find(effort => effort === value) ?? ''
}

// Keep the latest stable release per family, not preview aliases, vendor
// prefixes or dated duplicates. Compare numbers so 6.10 supersedes 6.9.
export function latestModelIds(ids: string[]): string[] {
  const families = new Map<string, { id: string; major: number; minor: number }>()
  for (const id of ids) {
    const match = /^gpt-(\d+)(?:\.(\d+))?-(astra|sol)$/i.exec(id)
    if (!match) continue
    const family = match[3].toLowerCase()
    const major = Number(match[1])
    const minor = Number(match[2] ?? 0)
    if (major < 6 || (major === 6 && minor < (family === 'astra' ? 3 : 2))) continue
    const previous = families.get(family)
    if (!previous || major > previous.major || (major === previous.major && minor > previous.minor)) {
      families.set(family, { id, major, minor })
    }
  }
  return ['astra', 'sol'].flatMap(family => families.get(family)?.id ?? [])
}

export function parseModelCapabilities(row: {
  id?: string; model?: string; hidden?: boolean; supportedReasoningEfforts?: Array<{ reasoningEffort: string }>
  defaultReasoningEffort?: string; inputModalities?: string[]; serviceTiers?: Array<{ id: string }>
  additionalSpeedTiers?: string[]
}): ModelCapabilities | null {
  const id = row.id?.trim() || row.model?.trim()
  if (!id || row.hidden) return null
  const supported = row.supportedReasoningEfforts?.map(option => option.reasoningEffort)
  const tiers = row.serviceTiers?.map(tier => tier.id) ?? row.additionalSpeedTiers ?? []
  return {
    id,
    efforts: REASONING_EFFORTS.filter(effort => supported?.includes(effort)),
    defaultEffort: normalizeReasoningEffort(row.defaultReasoningEffort),
    images: row.inputModalities?.length ? row.inputModalities.includes('image') : undefined,
    fastTier: tiers.find(id => id === 'priority' || id === 'fast'),
  }
}

export function availableEfforts(model?: ModelCapabilities): ReasoningEffort[] {
  return model?.efforts.length ? model.efforts : ['low', 'medium', 'high', 'xhigh']
}

export function compatibleEffort(effort: ReasoningEffort | '', model?: ModelCapabilities): ReasoningEffort | '' {
  const choices = availableEfforts(model)
  if (effort && choices.includes(effort)) return effort
  const fallback = model?.defaultEffort
  if (fallback && fallback !== 'persistent' && choices.includes(fallback)) return fallback
  return choices.find(choice => choice !== 'persistent') ?? ''
}

export function normalizeQueuedSettings(record: Record<string, unknown>): Partial<ModelSettings> {
  const model = typeof record.model === 'string' ? record.model.trim() : ''
  const effort = normalizeReasoningEffort(record.effort)
  const serviceTier = record.serviceTier
  return {
    ...(model ? { model } : {}),
    ...(effort ? { effort } : {}),
    ...(serviceTier === null || typeof serviceTier === 'string' ? { serviceTier } : {}),
  }
}
