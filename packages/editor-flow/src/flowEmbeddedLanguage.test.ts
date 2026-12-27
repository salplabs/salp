import { describe, expect, it } from 'vite-plus/test'
import {
  embeddedLanguageMatches,
  embeddedModeOptions,
  matchingEmbeddedLanguage
} from './flowEmbeddedLanguage'

const rule = (language: string, starts_with: string[] = [], not_starts_with: string[] = []) => ({
  language,
  starts_with,
  not_starts_with,
  leading_slash: 'optional' as const
})

describe('Flow embedded language selection', () => {
  it('matches prefixes and exclusions against trimmed values', () => {
    expect(embeddedLanguageMatches(rule('mcfunction', ['/']), '  /say hi')).toBe(true)
    expect(embeddedLanguageMatches(rule('molang', [], ['/', '@']), ' @s')).toBe(false)
  })

  it('selects the first matching schema rule for union fields', () => {
    const rules = [rule('mcfunction', ['/']), rule('molang', [], ['/', '@'])]
    expect(matchingEmbeddedLanguage(rules, '/say hi')?.language).toBe('mcfunction')
    expect(matchingEmbeddedLanguage(rules, 'query.is_on_ground')?.language).toBe('molang')
    expect(matchingEmbeddedLanguage(rules, '@event')?.language).toBeUndefined()
  })

  it('offers only supported language modes plus auto and plain text', () => {
    expect(embeddedModeOptions([rule('mcfunction'), rule('molang'), rule('unknown')])).toEqual([
      { label: 'Auto', value: 'auto' },
      { label: 'Command', value: 'mcfunction' },
      { label: 'Molang', value: 'molang' },
      { label: 'Plain text', value: 'plaintext' }
    ])
  })
})
