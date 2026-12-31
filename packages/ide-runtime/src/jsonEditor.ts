import { runLanguageQuery, type LanguageQueryConnection } from './languageQueries'
import { oneShotRequest, type LspRequestConnection } from './lspRequests'
import type { TransformerComment, TransformerDescriptor } from '@salplabs/protocol'

import type { JsonEditorModel, JsonEditorValue, SchemaReferencePlace } from '@salplabs/protocol'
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
} from '@salplabs/protocol'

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
  options?: ModelOptions
): Promise<Array<JsonEditorModel | null>> {
  const shapes = await requestShapes(connection, uri, pointers, signal, options)
  return shapes.map((shape, index) => {
    if (!shape) return null
    const pointer = pointers[index]!
    return shape.model.pointer === pointer ? shape.model : { ...shape.model, pointer }
  })
}

/**
 * The same models the way `read` sees them. What it makes of a shape stays with the shape: it
 * is the same for all places and files that look like that, and goes when the shape is forgotten.
 * There should be one `read` for all requests, because a shape keeps what the last one has made.
 */
export async function requestJsonEditorViews<T>(
  connection: LanguageQueryConnection,
  uri: string,
  pointers: readonly string[],
  read: (model: JsonEditorModel) => T,
  signal?: AbortSignal,
  options?: ModelOptions
): Promise<Array<JsonEditorView<T> | null>> {
  const shapes = await requestShapes(connection, uri, pointers, signal, options)
  return shapes.map(shape => {
    if (!shape) return null
    if (shape.read !== read) {
      shape.view = read(shape.model)
      shape.read = read
    }
    return { view: shape.view as T, diagnostics: shape.model.diagnostics }
  })
}

export interface JsonEditorView<T> {
  readonly view: T
  readonly diagnostics: JsonEditorModel['diagnostics']
}

type ModelOptions = { recursive?: boolean; skipValidation?: boolean; beforeIndexed?: boolean }

/** What models have in common that only differ in where they are. */
interface ModelShape {
  readonly model: JsonEditorModel
  read?: (model: JsonEditorModel) => unknown
  view?: unknown
}

async function requestShapes(
  connection: LanguageQueryConnection,
  uri: string,
  pointers: readonly string[],
  signal?: AbortSignal,
  options?: ModelOptions
): Promise<Array<ModelShape | null>> {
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
    const name = answer.shapes?.[index]
    // Another request can have brought the same one in the meantime.
    const known = (name && (shapes.get(name) ?? kept.get(name))) || (model && { model })
    if (!name || !known) return known
    kept.set(name, known)
    // Those that were used last go last, and the first ones are forgotten.
    shapes.delete(name)
    shapes.set(name, known)
    if (shapes.size > MOST_SHAPES) shapes.delete(shapes.keys().next().value!)
    return known
  })
}

/**
 * What models looked like, by the name that the server gave it. Hundreds of groups in a file have
 * the same one, which takes 200 KB to describe, so it is only sent once.
 */
const shapesOf = new WeakMap<LanguageQueryConnection, Map<string, ModelShape>>()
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
