import {
  contributedLanguage,
  contributedLanguageForPath,
  type ContributedLanguage
} from '~/extensions/languages'

export type EditorLanguage =
  | 'javascript'
  | 'json'
  | 'jsonc'
  | (string & Record<never, never>)
  | 'molang'
  | 'mcfunction'
  | 'lang'
  | 'markdown'
  | 'plaintext'

/** LSP textDocument languageId values recognized by Salp LSP. */
type LspLanguageId =
  | 'json'
  | 'jsonc'
  | (string & Record<never, never>)
  | 'molang'
  | 'mcfunction'
  | 'lang'
  | 'markdown'
  | 'javascript'
  | 'typescript'
  | 'plaintext'

/** Map a workspace path to the workbench editor language. */
export function languageFromPath(
  path: string,
  languages?: readonly ContributedLanguage[]
): EditorLanguage {
  const lower = path.toLowerCase()
  // Resource pack materials are JSON with comments.
  if (lower.endsWith('.jsonc') || lower.endsWith('.material')) {
    return 'jsonc'
  }
  if (lower.endsWith('.json')) {
    return 'json'
  }
  if (lower.endsWith('.molang')) {
    return 'molang'
  }
  if (lower.endsWith('.mcfunction')) {
    return 'mcfunction'
  }
  if (lower.endsWith('.lang')) {
    return 'lang'
  }
  if (lower.endsWith('.md') || lower.endsWith('.markdown')) {
    return 'markdown'
  }
  if (
    lower.endsWith('.js') ||
    lower.endsWith('.jsx') ||
    lower.endsWith('.mjs') ||
    lower.endsWith('.cjs') ||
    lower.endsWith('.ts') ||
    lower.endsWith('.tsx') ||
    lower.endsWith('.mts') ||
    lower.endsWith('.cts')
  ) {
    return 'javascript'
  }
  return contributedLanguageForPath(lower, languages)?.id ?? 'plaintext'
}

/** Map editor language / path to an LSP language id. */
export function lspLanguageIdFromPath(
  path: string,
  language?: EditorLanguage,
  languages?: readonly ContributedLanguage[]
): LspLanguageId {
  const lang = language ?? languageFromPath(path, languages)
  switch (lang) {
    case 'json':
      return 'json'
    case 'jsonc':
      return 'jsonc'
    case 'molang':
      return 'molang'
    case 'mcfunction':
      return 'mcfunction'
    case 'lang':
      return 'lang'
    case 'markdown':
      return 'markdown'
    case 'javascript': {
      const lower = path.toLowerCase()
      if (
        lower.endsWith('.ts') ||
        lower.endsWith('.tsx') ||
        lower.endsWith('.mts') ||
        lower.endsWith('.cts')
      ) {
        return 'typescript'
      }
      return 'javascript'
    }
    default:
      return contributedLanguage(lang, languages)?.id ?? 'plaintext'
  }
}

/** Script analysis uses the embedded tsrs engine behind the same LSP connection. */
export function isSalpLspLanguage(
  languageId: LspLanguageId,
  languages?: readonly ContributedLanguage[]
): boolean {
  return (
    languageId === 'json' ||
    languageId === 'jsonc' ||
    contributedLanguage(languageId, languages) !== undefined ||
    languageId === 'molang' ||
    languageId === 'mcfunction' ||
    languageId === 'lang' ||
    languageId === 'javascript' ||
    languageId === 'typescript'
  )
}
