import type { LexerSpec } from '@salplabs/pegea/lexer/spec'
import type { ExtensionLanguageIndentation } from '@salplabs/ide-runtime/protocol'

/** A language an extension contributes, as the language server reads it. */
export type ContributedLanguage = {
  id: string
  extensions: string[]
  lexer?: LexerSpec | null
  lineComment?: string | null
  completionTriggers?: string[]
  indentation?: ExtensionLanguageIndentation | null
}

export function contributedLanguage(id: string, languages: readonly ContributedLanguage[] = []) {
  return languages.find(language => language.id === id)
}

export function contributedLanguageForPath(
  path: string,
  languages: readonly ContributedLanguage[] = []
) {
  const lower = path.toLowerCase()
  return languages.find(language =>
    language.extensions.some(extension => lower.endsWith(extension.toLowerCase()))
  )
}

/** Those of the installed extensions, also while the language server is offline. */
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
export function editorLanguages(server: readonly ContributedLanguage[] = []) {
  return local.length ? [...local, ...server] : server
}
