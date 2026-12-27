import { createEffect, createMemo, createSignal, onCleanup, refresh, untrack } from 'solid-js'
import {
  isJsonEditorBudgetError,
  requestJsonEditorCompletionPage,
  requestJsonEditorModels
} from '@salpland/ide-runtime/browser'
import type { JsonEditorModel, LanguageServerConnection } from '@salpland/ide-runtime/protocol'
import {
  emptyFormSchema,
  formIssuesByPointer,
  formSchemaFromEditorModel,
  inferFormSchema,
  type FormRow,
  type FormSchema
} from '@salpland/editor-json-form'
import { escapePointerSegment, jsoncNodeLocations, pointerSegments } from '@salpland/json-source'
import { jsonVisualSchemaSource } from '../../../app/features/json-form/jsonSchemaModel'

type Entry = {
  model: JsonEditorModel | null
  source: string | undefined
}
type SchemaInputs = {
  connection: LanguageServerConnection | null | undefined
  uri: string | null | undefined
  source: string
  value: unknown
  pointers: readonly string[]
  publishedDiagnostics: boolean
  priority?: readonly string[]
}
const cache = new Map<string, Map<string, Entry>>()
/** Connections whose project index has finished; their answers include project references. */
const indexedConnections = new WeakSet<LanguageServerConnection>()
/** Coalesce one frame of typing; a schema batch itself costs a few milliseconds. */
const EDIT_COALESCE_MS = 16
/** Backoff while the language server cannot answer a first load yet, about 16 seconds in total. */
const FIRST_LOAD_RETRY_DELAYS = [80, 160, 320, 640, 1200, 2400, 4000, 7000]
const REFRESH_RETRY_DELAYS = [80, 160, 240]
/** The server rejects more than 64 pointers per request and shares one budget across them. */
const MAX_BATCH_POINTERS = 32
export function abortableDelay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => {
      clearTimeout(timer)
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', stop)
      resolve()
    }, ms)
    if (signal.aborted) stop()
    else signal.addEventListener('abort', stop, { once: true })
  })
}
/** The server answered that this pointer alone exceeds its projection budget. */
const OVERSIZED = Symbol('oversized')
type Answer = JsonEditorModel | null | typeof OVERSIZED
/**
 * The server divides one projection budget across a batch, so a batch with a
 * large pointer can fail although each pointer fits alone. Ask in halves.
 */
async function requestWithinBudget(
  connection: LanguageServerConnection,
  uri: string,
  pointers: readonly string[],
  signal: AbortSignal,
  options: { recursive: boolean; skipValidation: boolean; beforeIndexed?: boolean }
): Promise<Answer[]> {
  try {
    return await requestJsonEditorModels(connection, uri, pointers, signal, options)
  } catch (error) {
    if (signal.aborted || !isJsonEditorBudgetError(error)) throw error
    if (pointers.length === 1) return [OVERSIZED]
    const middle = Math.ceil(pointers.length / 2)
    const head = await requestWithinBudget(
      connection,
      uri,
      pointers.slice(0, middle),
      signal,
      options
    )
    return [
      ...head,
      ...(await requestWithinBudget(connection, uri, pointers.slice(middle), signal, options))
    ]
  }
}
/** One request whose answers several waiters may share. */
type Flight = {
  answers: Promise<Answer[]>
  controller: AbortController
  keys: string[]
  waiters: number
}
/** Answers on their way, by connection, then document, validation, source tag and pointer. */
const inflight = new WeakMap<
  LanguageServerConnection,
  Map<string, { flight: Flight; index: number }>
>()
/** A re-run of the same view asks again within a frame; keep orphaned answers that long. */
const ORPHAN_GRACE_MS = 50
/**
 * Share in-flight answers. The server cannot cancel a started query, so a view
 * that re-runs (indexing finished, other rows visible) waits for the answer
 * already on its way instead of queueing the same work behind it. A request
 * nobody waits for any more is aborted after a short grace period.
 */
function requestShared(
  connection: LanguageServerConnection,
  uri: string,
  tag: string,
  pointers: readonly string[],
  signal: AbortSignal,
  options: { recursive: boolean; skipValidation: boolean; beforeIndexed?: boolean }
): Promise<Answer[]> {
  if (signal.aborted)
    return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  let pending = inflight.get(connection)
  if (!pending) inflight.set(connection, (pending = new Map()))
  const shared = pending
  const key = (pointer: string) =>
    `${uri}\u0000${options.skipValidation}\u0000${tag}\u0000${pointer}`
  const forget = (flight: Flight) =>
    flight.keys.forEach(entry => {
      if (shared.get(entry)?.flight === flight) shared.delete(entry)
    })
  const fresh = pointers.filter(pointer => !shared.has(key(pointer)))
  if (fresh.length) {
    const controller = new AbortController()
    const flight: Flight = {
      answers: requestWithinBudget(connection, uri, fresh, controller.signal, options),
      controller,
      keys: fresh.map(key),
      waiters: 0
    }
    fresh.forEach((pointer, index) => shared.set(key(pointer), { flight, index }))
    void flight.answers.catch(() => undefined).finally(() => forget(flight))
  }
  const parts = pointers.map(pointer => shared.get(key(pointer))!)
  const flights = [...new Set(parts.map(part => part.flight))]
  flights.forEach(flight => flight.waiters++)
  let released = false
  const release = () => {
    if (released) return
    released = true
    signal.removeEventListener('abort', abort)
    for (const flight of flights) {
      if (--flight.waiters) continue
      setTimeout(() => {
        if (flight.waiters) return
        forget(flight)
        flight.controller.abort()
      }, ORPHAN_GRACE_MS)
    }
  }
  let abort = () => undefined as void
  return new Promise<Answer[]>((resolve, reject) => {
    abort = () => {
      release()
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal.addEventListener('abort', abort, { once: true })
    Promise.all(parts.map(part => part.flight.answers.then(answers => answers[part.index] ?? null)))
      .then(resolve, reject)
      .finally(release)
  })
}
function at(value: unknown, pointer: string): unknown {
  for (const segment of pointerSegments(pointer)) {
    if (value === null || typeof value !== 'object') return undefined
    value = Array.isArray(value)
      ? value[Number(segment)]
      : (value as Record<string, unknown>)[segment]
  }
  return value
}
/** Async memos own request dependencies and abort work when their question changes. */
export function useJsonSchemas(input: () => SchemaInputs) {
  const [observed, setObserved] = createSignal<readonly string[]>([])
  // Schemas load before project indexing finishes, then once more with project
  // references (known identifiers, block names) when it does.
  const [indexed, setIndexed] = createSignal(false, { ownedWrite: true })
  createEffect(
    () => input().connection,
    connection => {
      setIndexed(!!connection && indexedConnections.has(connection))
      if (!connection || indexedConnections.has(connection)) return
      let live = true
      connection.ready.then(
        () => {
          indexedConnections.add(connection)
          if (live) setIndexed(true)
        },
        () => undefined
      )
      return () => {
        live = false
      }
    }
  )
  let previousSource: string | undefined
  const sourceText = createMemo(() => jsonVisualSchemaSource(input().source))
  const request = createMemo(
    () => {
      const current = input()
      const text = sourceText()
      const delay = previousSource !== undefined && previousSource !== text ? EDIT_COALESCE_MS : 0
      previousSource = text
      const indexedNow = indexed()
      const observedKeys = observed()
      const keys = [...new Set(['', ...current.pointers, ...observedKeys])]
      const initial = current.uri
        ? (cache.get(current.uri) ?? new Map<string, Entry>())
        : new Map<string, Entry>()
      const previous = new Map(initial)
      const abort = new AbortController()
      onCleanup(() => abort.abort())
      return (async function* () {
        if (!current.connection || !current.uri) {
          yield new Map<string, Entry>()
          return
        }
        // A new view can show its cached schema while its current source is validated.
        yield previous
        // An index that finished before this view opened settles within a task;
        // asking first without it would request every schema twice.
        const ready =
          indexedNow ||
          (await Promise.race([
            current.connection.ready.then(
              () => true,
              () => false
            ),
            new Promise<false>(resolve => setTimeout(() => resolve(false), 0))
          ]))
        if (abort.signal.aborted) return
        // Answers given before indexing finished are refreshed once it does.
        const tag = ready ? text : `\u0000unindexed\n${text}`
        const stale = keys.filter(key => previous.get(key)?.source !== tag)
        if (!stale.length) return
        if (delay) {
          try {
            await abortableDelay(delay, abort.signal)
          } catch {
            return
          }
        }
        const priority = stale.filter(
          key =>
            key === '' ||
            observedKeys.includes(key) ||
            (current.priority ?? current.pointers.slice(0, 2)).includes(key)
        )
        const batches = [priority, stale.filter(key => !priority.includes(key))].flatMap(batch =>
          Array.from({ length: Math.ceil(batch.length / MAX_BATCH_POINTERS) }, (_, index) =>
            batch.slice(index * MAX_BATCH_POINTERS, (index + 1) * MAX_BATCH_POINTERS)
          )
        )
        for (const batch of batches) {
          const pointers = batch.map(key =>
            key.endsWith('/*')
              ? `${key.slice(0, -2)}/${Array.isArray(at(current.value, key.slice(0, -2))) ? (at(current.value, key.slice(0, -2)) as unknown[]).length : 0}`
              : key
          )
          let models: Answer[] | null = null
          try {
            // An all-null answer means the server cannot answer yet (still
            // indexing or loading its catalog). Keep asking with backoff while
            // this view is current.
            // A refresh that already shows schemas retries briefly; a first load
            // with nothing to show waits for the server much longer.
            const delays = batch.some(key => !previous.get(key)?.model)
              ? FIRST_LOAD_RETRY_DELAYS
              : REFRESH_RETRY_DELAYS
            for (let attempt = 0; attempt <= delays.length; attempt++) {
              models = await requestShared(
                current.connection,
                current.uri,
                tag,
                pointers,
                abort.signal,
                {
                  recursive: false,
                  skipValidation: current.publishedDiagnostics,
                  beforeIndexed: true
                }
              )
              if (models.some(model => model !== null) || attempt === delays.length) break
              await abortableDelay(delays[attempt]!, abort.signal)
            }
          } catch {
            models = null
          }
          if (abort.signal.aborted) return
          if (models) {
            // An all-null answer means the server never became ready; keep earlier
            // schemas and ask again on the next change instead of caching nothing.
            // An oversized pointer is an answer for this source: it has no model.
            const answers = models
            const answered = answers.some(model => model !== null)
            batch.forEach((key, index) => {
              const model = answers[index]
              previous.set(
                key,
                answered
                  ? {
                      source: tag,
                      model:
                        model === OVERSIZED ? null : (model ?? previous.get(key)?.model ?? null)
                    }
                  : { source: undefined, model: previous.get(key)?.model ?? null }
              )
            })
          } else {
            // A failed RPC has not validated this source. Keep any earlier
            // schema, and let refresh/reopening ask the server again.
            for (const key of batch) {
              if (!previous.has(key)) previous.set(key, { source: undefined, model: null })
            }
          }
          // Cache failures too: a re-run that starts without these rows shows
          // them loading again, which changes the observed rows and asks again.
          cache.delete(current.uri)
          cache.set(current.uri, new Map(previous))
          if (cache.size > 24) cache.delete(cache.keys().next().value!)
          yield new Map(previous)
        }
      })()
    },
    { loadingValue: new Map<string, Entry>() }
  )
  const entries = request
  const root = createMemo(() => {
    const model = entries().get('')?.model
    return model ? formSchemaFromEditorModel(model) : emptyFormSchema()
  })
  const resolved = new WeakMap<FormSchema, WeakMap<JsonEditorModel, FormSchema>>()
  const resolve = (pointer: string, fallback: FormSchema): FormSchema => {
    const loaded = entries()
    const object = pointer ? loaded.get(pointer)?.model : null
    const item = loaded.get(`${pointer}/*`)?.model
    const model = object ?? (item?.properties.length && !fallback.items ? item : null)
    if (!model) return fallback
    let pair = resolved.get(fallback)
    if (!pair) resolved.set(fallback, (pair = new WeakMap()))
    let result = pair.get(model)
    if (!result) {
      const schema = formSchemaFromEditorModel(model)
      result = object
        ? {
            ...fallback,
            properties: schema.properties,
            dynamic: schema.dynamic ?? fallback.dynamic,
            partial: false
          }
        : { ...fallback, items: schema }
      pair.set(model, result)
    }
    return result
  }
  const schemaAt = (pointer: string): FormSchema => {
    let schema = root(),
      current = ''
    for (const segment of pointerSegments(pointer)) {
      const parent = at(input().value, current)
      current += `/${escapePointerSegment(segment)}`
      const child = Array.isArray(parent)
        ? schema.items
        : (schema.properties.find(property => property.name === segment)?.schema ??
          schema.dynamic?.schema)
      schema = resolve(
        current,
        child && (child.types.length || child.properties.length)
          ? child
          : inferFormSchema(at(input().value, current))
      )
    }
    return schema
  }
  return {
    root,
    schemaAt,
    resolve,
    entries,
    available: () => !!(input().connection && input().uri),
    initializing: () => !!(input().connection && input().uri) && !entries().has(''),
    diagnostics: () => formIssuesByPointer(entries().get('')?.model?.diagnostics ?? []),
    isLoading: (pointer: string) =>
      !!(input().connection && input().uri) && !entries().has(pointer),
    refresh: () => refresh(request),
    observeRows(rows: readonly FormRow[]) {
      const keys = rows.flatMap(row =>
        row.kind !== 'field' || !row.expanded
          ? []
          : row.widget === 'object' &&
              (row.schema.partial || (!row.schema.properties.length && !row.schema.dynamic))
            ? [row.pointer]
            : row.widget === 'array' && !row.schema.items
              ? [`${row.pointer}/*`]
              : []
      )
      if (JSON.stringify(untrack(observed)) !== JSON.stringify(keys)) setObserved(keys)
    },
    async loadOptions(pointer: string) {
      const current = untrack(input)
      const node = jsoncNodeLocations(current.source).get(pointer)
      if (!current.connection || !current.uri || !node) return { items: [], isIncomplete: false }
      const lines = current.source.slice(0, node.valueStart ?? node.start).split(/\r?\n/)
      try {
        return await requestJsonEditorCompletionPage(current.connection, current.uri, {
          line: lines.length - 1,
          character: lines.at(-1)?.length ?? 0
        })
      } catch {
        return { items: [], isIncomplete: false }
      }
    }
  }
}
