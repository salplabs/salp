import type { ExtensionLanguageIndentation } from '@salpland/ide-runtime/protocol'
import { bundledExtensions } from './bundled'

/** A language an extension contributes, as the language server reads it. */
export type ContributedLanguage = {
  id: string
  extensions: string[]
  lineComment?: string | null
  completionTriggers?: string[]
  indentation?: ExtensionLanguageIndentation | null
}

export const bundledLanguages: readonly ContributedLanguage[] = bundledExtensions.flatMap(
  manifest => manifest.contributes?.languages ?? []
)

export function contributedLanguage(
  id: string,
  languages: readonly ContributedLanguage[] = bundledLanguages
) {
  return languages.find(language => language.id === id)
}

export function contributedLanguageForPath(
  path: string,
  languages: readonly ContributedLanguage[] = bundledLanguages
) {
  const lower = path.toLowerCase()
  return languages.find(language =>
    language.extensions.some(extension => lower.endsWith(extension.toLowerCase()))
  )
}
