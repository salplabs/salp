import { runLanguageQuery, type LanguageQueryConnection } from './languageQueries'
import { oneShotRequest, type LspRequestConnection } from './lspRequests'
import type { TransformerComment, TransformerDescriptor } from '@salpland/protocol'

import type { JsonEditorModel, JsonEditorValue, SchemaReferencePlace } from '@salpland/protocol'
export type {
  JsonEditorProperty,
  JsonEditorConstraints,
  JsonEditorReference,
  JsonEditorEmbeddedLanguage,
  JsonEditorValue,
  JsonEditorDynamicProperty,
  JsonEditorPropertyNamePattern,
  JsonEditorModel,
  JsonEditorDiagnostic
} from '@salpland/protocol'

export type JsonEditorCompletionPage = { items: JsonEditorValue[]; isIncomplete: boolean }

/** Read the LSP's catalog-resolved editor model at a JSON Pointer. */
export async function requestJsonEditorModel(
  connection: LanguageQueryConnection,
  uri: string,
  pointer = '',
  signal?: AbortSignal,
  options?: { recursive?: boolean }
): Promise<JsonEditorModel | null> {
  const models = await requestJsonEditorModels(connection, uri, [pointer], signal, options)
  return models[0] ?? null
}

/**
 * Editor models at several pointers of one document in a single round trip,
 * in request order. Budget and cancellation failures propagate to the caller.
 *
 * `beforeIndexed` answers while the project is still indexing, from the open
 * document and the bundled catalog; project-wide reference values arrive once
 * indexing finishes, so callers should ask again then.
 */
export async function requestJsonEditorModels(
  connection: LanguageQueryConnection,
  uri: string,
  pointers: readonly string[],
  signal?: AbortSignal,
  options?: { recursive?: boolean; skipValidation?: boolean; beforeIndexed?: boolean }
): Promise<Array<JsonEditorModel | null>> {
  if (!pointers.length) return []
  let shapes = shapesOf.get(connection)
  if (!shapes) shapesOf.set(connection, (shapes = new Map()))
  const kept = new Map(shapes)
  const answer = await runLanguageQuery(
    connection,
    {
      type: 'jsonEditorModels',
      uri,
      pointers: [...pointers],
      recursive: options?.recursive ?? false,
      known: [...kept.keys()],
      ...(options?.skipValidation ? { skipValidation: true } : {})
    },
    'jsonEditorModels',
    signal,
    { beforeIndexed: options?.beforeIndexed }
  )
  return answer.models.map((model, index) => {
    const shape = answer.shapes?.[index]
    if (!shape) return model
    const known = kept.get(shape) ?? model
    if (!known) return null
    kept.set(shape, known)
    // Those that were used last go last, and the first ones are forgotten.
    shapes.delete(shape)
    shapes.set(shape, known)
    if (shapes.size > MOST_SHAPES) shapes.delete(shapes.keys().next().value!)
    const pointer = pointers[index]!
    return known.pointer === pointer ? known : { ...known, pointer }
  })
}

/**
 * What models looked like, by the name that the server gave it. Hundreds of groups in a file have
 * the same one, which takes 200 KB to describe, so it is only sent once. Whoever derives something
 * from `properties` can keep it by that list, because all of them share it.
 */
const shapesOf = new WeakMap<LanguageQueryConnection, Map<string, JsonEditorModel>>()
const MOST_SHAPES = 128

/** Every place below a pointer whose schema refers to a kind of name, for example `entity` `event`. */
export async function requestSchemaReferencePlaces(
  connection: LanguageQueryConnection,
  query: { uri: string; pointer: string; kind: string; key: string },
  signal?: AbortSignal
): Promise<SchemaReferencePlace[]> {
  const type = 'schemaReferencePlaces'
  const result = await runLanguageQuery(connection, { type, ...query }, type, signal)
  return result.places
}

/**
 * True when the server refused a batch because its pointers together exceed
 * the shared projection budget. The same pointers in smaller batches may fit.
 */
export function isJsonEditorBudgetError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  return message.includes('exceeds its projection budget')
}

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

function parseJsonValue(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch {
    return { ok: false }
  }
}

/**
 * Turn a completion's insert text into the JSON value it produces.
 *
 * Inside an already-open string the server completes only the remainder, so
 * the text is a partial literal such as `baby"` (closing quote only) or
 * `"baby` (opening quote only). Restore the missing quote instead of keeping
 * the quote as part of the value.
 */
function completionValue(text: string): unknown {
  const complete = parseJsonValue(text)
  if (complete.ok) return complete.value
  const trimmed = text.trim()
  const closesString = trimmed.endsWith('"') && !trimmed.endsWith('\\"')
  if (closesString && !trimmed.startsWith('"')) {
    const repaired = parseJsonValue(`"${trimmed}`)
    if (repaired.ok) return repaired.value
  }
  if (trimmed.startsWith('"') && !closesString) {
    const repaired = parseJsonValue(`${trimmed}"`)
    if (repaired.ok) return repaired.value
  }
  return text
}

/** Request the next page of schema values for a visual property editor. */
export function requestJsonEditorCompletionPage(
  connection: LspRequestConnection,
  uri: string,
  position: { line: number; character: number }
): Promise<JsonEditorCompletionPage> {
  return oneShotRequest(
    connection,
    'textDocument/completion',
    {
      textDocument: { uri },
      position,
      context: { triggerKind: 3 }
    },
    result => {
      const list = result as {
        items?: unknown
        itemDefaults?: { insertTextFormat?: unknown }
        isIncomplete?: unknown
      } | null
      const rawItems = Array.isArray(result) ? result : Array.isArray(list?.items) ? list.items : []
      const defaultFormat = list?.itemDefaults?.insertTextFormat
      const items = rawItems.flatMap((item): JsonEditorValue[] => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) return []
        const raw = item as Record<string, unknown>
        const label = typeof raw.label === 'string' ? raw.label : null
        const edit =
          raw.textEdit && typeof raw.textEdit === 'object' && !Array.isArray(raw.textEdit)
            ? (raw.textEdit as Record<string, unknown>)
            : null
        const insertText =
          typeof edit?.newText === 'string'
            ? edit.newText
            : typeof raw.insertText === 'string'
              ? raw.insertText
              : label
        if (!insertText) return []
        const text =
          (raw.insertTextFormat ?? defaultFormat) === 2
            ? insertText
                .replace(/\$\{\d+:([^}]*)\}/g, '$1')
                .replace(/\$\{\d+\}/g, '')
                .replace(/\$\d+/g, '')
            : insertText
        const value = completionValue(text)
        return [
          {
            value,
            description: typeof raw.detail === 'string' ? raw.detail : null
          }
        ]
      })
      return {
        items,
        isIncomplete: list?.isIncomplete === true
      }
    }
  )
}
