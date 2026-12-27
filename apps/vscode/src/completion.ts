import type { CompletionItem, TextDocument } from 'vscode'

// The server advertises the union of all languages' triggers. Keep structural
// edits quiet so Enter can insert a line or split a bracket pair.
export function allowTrigger(language: string, character: string): boolean {
  switch (language) {
    case 'json':
    case 'jsonc':
      return ['"', '@', '<', '.', '/', ':', '=', '!', '-'].includes(character)
    case 'molang':
      return character === '.'
    case 'salp-lang':
      return character === '=' || character === '@' || character === '.'
    default:
      // Commands and extension languages have their own punctuation syntax.
      return true
  }
}

/**
 * VS Code matches an item against the text its edit replaces. Salp replaces a
 * whole JSON string, so the filter text needs the opening quote as well.
 */
export function matchQuotedEdits(
  document: Pick<TextDocument, 'lineAt'>,
  items: readonly CompletionItem[]
) {
  for (const item of items) {
    const range = item.range && 'inserting' in item.range ? item.range.inserting : item.range
    if (!range || document.lineAt(range.start.line).text[range.start.character] !== '"') continue
    const text = item.filterText ?? (typeof item.label === 'string' ? item.label : item.label.label)
    if (!text.startsWith('"')) item.filterText = '"' + text
  }
}

/** The space after a property's colon closes the value list that the colon opened. */
export function startsJsonValue(language: string, before: string): boolean {
  return (
    (language === 'json' || language === 'jsonc') &&
    /^[^"]*(?:"(?:[^"\\]|\\.)*"[^"]*)*"(?:[^"\\]|\\.)*"\s*: $/.test(before)
  )
}
