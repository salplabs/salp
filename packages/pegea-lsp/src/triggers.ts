import type { Text } from '@salpland/pegea/document'
import { matchScore } from './matching'

/** Members, and the paths of imports. */
const SCRIPT_TRIGGERS = '."\'`/@#'

/**
 * Characters that open suggestions besides letters. Brackets in JSON do not, so Enter behind one
 * starts a line instead of accepting something. The others there refine values: paths, Molang and
 * identifiers.
 */
const TRIGGERS: Record<string, string> = {
  json: '"@<./:=!',
  jsonc: '"@<./:=!',
  mcfunction: ' @,[{=:"<!~^-/.',
  molang: '.',
  javascript: SCRIPT_TRIGGERS,
  typescript: SCRIPT_TRIGGERS
}
const NO_WORD = /[\s"'{}[\],:]/
const LETTER = /[a-zA-Z_]/

export const isJson = (languageId: string) => languageId === 'json' || languageId === 'jsonc'

/**
 * Whether the server finds nothing for a longer word if it finds nothing for its start. Its own
 * languages all compare names by the same rules. Those of extensions do what they want.
 */
export const onlyNarrows = (languageId: string) => languageId in TRIGGERS

export type TriggerKind = 'character' | 'word' | null

/** What typing a character means for suggestions. `more` has triggers of an extension's language. */
export function triggerOf(
  languageId: string,
  character: string,
  text: Text,
  position: number,
  more: string
): TriggerKind {
  if ((TRIGGERS[languageId] ?? more).includes(character)) return 'character'
  if (LETTER.test(character)) return 'word'
  if (isJson(languageId)) {
    // Transformers have their options in the comment that a file starts with.
    if ((character === '(' || character === ',') && isInFirstComment(text, position))
      return 'character'
    return /[0-9-]/.test(character) || character > '\x7f' ? 'word' : null
  }
  return languageId === 'mcfunction' && /[0-9]/.test(character) ? 'word' : null
}

/**
 * Whether a list still fits after its part of the text became `typed`. Its names can have more than
 * a word, such as the rules in `// salp-ignore std/molang/unknown-query`.
 */
export function continuesList(
  languageId: string,
  typed: string,
  isInString: boolean,
  names: readonly string[] = []
): boolean {
  if (!isJson(languageId)) {
    if (!/[^\p{L}\p{N}_$]/u.test(typed)) return true
    if (/\s/.test(typed)) return false
    const lower = typed.toLowerCase()
    return names.some(name => matchScore(name, name.toLowerCase(), typed, lower) >= 0)
  }
  if (isInString) return !/["\r\n]/.test(typed)
  return !NO_WORD.test(typed)
}

/** Where the word starts that the names of a JSON list are compared with. */
export function jsonWordStart(text: Text, position: number, lowest: number): number {
  const from = Math.max(lowest, text.lineStart(text.lineAt(position)), position - 256)
  const before = text.slice(from, position)
  // The range of a property has its quote, and that of a value starts behind it.
  if (before.startsWith('"')) return from + 1
  for (let at = before.length; at > 0; at--) if (NO_WORD.test(before[at - 1]!)) return from + at
  return from
}

function isInFirstComment(text: Text, position: number): boolean {
  if (position > 4096) return false
  const before = text.slice(0, position).trimStart()
  return before.startsWith('/*') && !before.includes('*/', 2)
}
