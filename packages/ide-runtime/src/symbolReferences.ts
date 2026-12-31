import type { LanguageQuery, SymbolReferencePage } from '@salplabs/protocol'
import { runLanguageQuery, type LanguageQueryConnection } from './languageQueries'

/** Retained-source query: does not open a duplicate document or add scratch identifiers. */
export async function requestSymbolReferences(
  connection: LanguageQueryConnection,
  request: Omit<Extract<LanguageQuery, { type: 'symbolReferences' }>, 'type'>,
  signal?: AbortSignal
): Promise<SymbolReferencePage> {
  return (
    await runLanguageQuery(
      connection,
      { type: 'symbolReferences', ...request },
      'symbolReferences',
      signal
    )
  ).page
}
