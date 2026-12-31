import type { JsonEditorEmbeddedLanguage } from '@salplabs/protocol'

function embeddedLanguageMatches(rule: JsonEditorEmbeddedLanguage, value: string): boolean {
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
