import type { JsonEditorEmbeddedLanguage } from '@salpland/protocol'

export type FormEmbeddedMode = 'auto' | 'molang' | 'mcfunction' | 'plaintext'

export function embeddedLanguageMatches(rule: JsonEditorEmbeddedLanguage, value: string): boolean {
  const normalized = value.trimStart()
  return (
    (!rule.starts_with.length || rule.starts_with.some(prefix => normalized.startsWith(prefix))) &&
    !rule.not_starts_with.some(prefix => normalized.startsWith(prefix))
  )
}

export function matchingEmbeddedLanguage(
  rules: readonly JsonEditorEmbeddedLanguage[],
  value: string
): JsonEditorEmbeddedLanguage | undefined {
  return rules.find(rule => embeddedLanguageMatches(rule, value))
}

export function embeddedModeOptions(rules: readonly JsonEditorEmbeddedLanguage[]) {
  const languages = Array.from(new Set(rules.map(rule => rule.language))).filter(
    (language): language is 'molang' | 'mcfunction' =>
      language === 'molang' || language === 'mcfunction'
  )
  return [
    { label: 'Auto', value: 'auto' as const },
    ...languages.map(language => ({
      label: language === 'mcfunction' ? 'Command' : 'Molang',
      value: language
    })),
    { label: 'Plain text', value: 'plaintext' as const }
  ]
}
