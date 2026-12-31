import type { LexerSpec } from '@salplabs/pegea/lexer/spec'
import type { ExtensionLanguageIndentation } from '@salplabs/ide-runtime/protocol'
import { bundledExtensions } from './bundled'

/** A language an extension contributes, as the language server reads it. */
export type ContributedLanguage = {
  id: string
  extensions: string[]
  lexer?: LexerSpec | null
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

/** Local discovery also runs when the language service is offline. */
let local: readonly ContributedLanguage[] = []
const listeners = new Set<() => void>()
export function setEditorLanguages(next: readonly ContributedLanguage[]) {
  if (JSON.stringify(local) === JSON.stringify(next)) return
  local = next
  for (const listener of listeners) listener()
}

export function followEditorLanguages(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Keep these out of the list used for server requests. */
export function editorLanguages(server: readonly ContributedLanguage[] = bundledLanguages) {
  return local.length ? [...local, ...server] : server
}
