import type { TransformerComment, TransformerDescriptor } from '@salplabs/protocol'
import { runLanguageQuery, type LanguageQueryConnection } from './languageQueries'

export type JsonTransformers = {
  /** The leading comment; `null` when the file has none. */
  comment: TransformerComment | null
  /** Every transformer the project knows (built-in and plugins). */
  catalog: TransformerDescriptor[]
}

/** The file's top-level transformer comment and the transformer catalog. */
export async function requestJsonTransformers(
  connection: LanguageQueryConnection,
  uri: string,
  signal?: AbortSignal
): Promise<JsonTransformers> {
  const result = await runLanguageQuery(
    connection,
    { type: 'jsonTransformers', uri },
    'jsonTransformers',
    signal
  )
  return { comment: result.comment ?? null, catalog: result.catalog }
}
