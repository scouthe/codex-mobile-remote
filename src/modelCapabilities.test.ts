import { describe, expect, it } from 'vitest'
import { compatibleEffort, latestModelIds, normalizeQueuedSettings, parseModelCapabilities } from './modelCapabilities'

describe('Codex model policy', () => {
  it('keeps one stable Astra and Sol, with numeric versions and no legacy or vendor aliases', () => {
    const old = ['gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-5.5', 'gpt-6.2-astra',
      'gpt-6.1-terra', 'deepseek', 'vendor/gpt-6.3-astra', 'gpt-6.4-sol-preview']
    expect(latestModelIds(old)).toEqual([])
    expect(latestModelIds([...old, 'gpt-6.2-sol', 'gpt-6.3-astra'])).toEqual(['gpt-6.3-astra', 'gpt-6.2-sol'])
    expect(latestModelIds(['gpt-6.10-sol', 'gpt-6.9-sol', 'gpt-7-astra'])).toEqual(['gpt-7-astra', 'gpt-6.10-sol'])
  })

  it('allows advanced efforts only when declared; never falls back to persistent', () => {
    const model = parseModelCapabilities({
      id: 'gpt-6.3-astra', defaultReasoningEffort: 'persistent', inputModalities: ['text'],
      supportedReasoningEfforts: ['low', 'max', 'ultra', 'persistent'].map(reasoningEffort => ({ reasoningEffort })),
      serviceTiers: [{ id: 'priority' }],
    })!
    expect(model).toMatchObject({ efforts: ['low', 'max', 'ultra', 'persistent'], images: false, fastTier: 'priority' })
    expect(compatibleEffort('persistent', model)).toBe('persistent')
    expect(compatibleEffort('high', model)).toBe('low')
    expect(compatibleEffort('persistent')).not.toBe('persistent')
    expect(parseModelCapabilities({ id: 'hidden', hidden: true })).toBeNull()
  })

  it('preserves explicit tier resets and effort through queue serialization', () => {
    const settings = { model: 'gpt-6.3-astra', effort: 'persistent', serviceTier: null }
    expect(normalizeQueuedSettings(JSON.parse(JSON.stringify(settings)))).toEqual(settings)
    expect(normalizeQueuedSettings({ effort: 'invalid' })).toEqual({})
  })
})
