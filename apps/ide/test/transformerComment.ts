import type { TransformerCommentSource } from '@salplabs/editor-json-form'

const STATEMENT = /@([\w:-]+)(?:<([^>]*)>)?(?:\(([^)]*)\))?/g
const listOf = (text = '') => text.split(/,\s*/).filter(Boolean)

/** Reads a simple comment as the language server does, for tests that have no server. */
export function readComment(source: string): TransformerCommentSource | null {
  const end = source.indexOf('*/') + 2
  if (!source.startsWith('/*')) return null
  const statements = [...source.slice(0, end).matchAll(STATEMENT)].map(match => {
    const options = Object.fromEntries(listOf(match[2]).map(option => option.split('=')))
    return {
      name: match[1]!,
      arguments: listOf(match[3]),
      options,
      argumentLiterals: listOf(match[3]),
      optionLiterals: options,
      start: match.index,
      end: match.index + match[0].length
    }
  })
  return { start: 0, end, statements }
}
