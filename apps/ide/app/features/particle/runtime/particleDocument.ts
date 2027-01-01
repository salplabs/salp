import { createMemo, createStore, type Accessor } from '@solidjs/signals'
import { valueAtPointer } from '@salplabs/json-source'
import { Edits, SharedTape } from '@salplabs/json-source/tape'
import { normalizeMolangExpressions } from '@salplabs/molang/json'
import {
  collectParticleEffectEdits,
  freeParticleRandomSlots,
  particleRandomUses,
  particleField,
  particleValueContext,
  particleValueEdit,
  readParticleEffect,
  readParticleValue,
  writeParticleValue,
  type ParticleEffectEdit,
  type ParticleRandomSlot,
  type ParticleReadValue,
  type ParticleValue
} from '@salplabs/editor-particle'
import { parseParticleDocument, type ParticleConfig } from '@salplabs/particle-renderer/core'
import { createAsyncGeneration } from '~/workbench/editorPanels/previewRuntimeSession'
import type { DocumentResource } from '~/workbench/resources/editorResources'
import { missingFileError } from '~/workbench/resources/resourceAccess'
import { createParticleMolangValidation } from '../particleMolangValidation'

type Options = {
  path: Accessor<string>
  linked?: Accessor<{ path: string; resource: DocumentResource | undefined } | null>
  readonly: () => boolean
  resource: Accessor<DocumentResource | undefined>
  /** Runs after a committed edit, for texture and state refreshes. A drag changes neither. */
  onCommitted(): void | Promise<void>
}

const object = (value: unknown): Record<string, unknown> | null =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null

function createParticleSource(
  path: Accessor<string>,
  resource: Accessor<DocumentResource | undefined>
) {
  const parsed = createMemo(() => object(resource()?.parsed.value))
  const config = createMemo<ParticleConfig | null>(() => {
    const value = parsed()
    if (!value) return null
    try {
      return parseParticleDocument({ path: path(), source: value })
    } catch {
      return null
    }
  })
  return { parsed, config, resource }
}

/**
 * The open particle file: its parsed effect for the studio, its renderer
 * configuration for the preview, and the only path for edits. Every edit is
 * one `ParticleEffectEdit` applied inside the document's mutation queue.
 */
export function createParticleDocument(options: Options) {
  const generation = createAsyncGeneration()
  const molang = createParticleMolangValidation()
  const [errors, setErrors] = createStore<Record<string, string>>({})
  // A plain variable: Solid publishes signal writes at flush, but a drag's
  // writes must join the group the moment the gesture starts.
  // Each gesture tracks its own newest write, so starting the next drag never
  // discards the previous drag's final value while it is still queued.
  let gesture: { group: string; latest: number } | null = null
  let gestureSerial = 0

  const root = createParticleSource(options.path, options.resource)
  const selected = createMemo(() => {
    const part = options.linked?.()
    return part
      ? createParticleSource(
          () => part.path,
          () => part.resource
        )
      : root
  })
  const selectedResource = () => selected().resource()
  const source = createMemo(() => selectedResource()?.source.value ?? '')
  const parsed = () => selected().parsed()
  const config = () => selected().config()
  /** Versioned Molang (`{ expression, version }`) reads as its expression. */
  const normalized = createMemo(() => normalizeMolangExpressions(parsed()))
  const effect = createMemo(() => {
    const value = parsed()
    return value ? readParticleEffect(value) : null
  })
  const context = createMemo(() => particleValueContext(normalized()))
  const curveKeys = createMemo(() => effect()?.curves.map(curve => curve.key) ?? [])

  const sourceError = createMemo(() => selectedResource()?.sourceError.value ?? null)
  const editError = createMemo(
    () => missingFileError(selectedResource()) ?? selectedResource()?.editError.value ?? null
  )
  const sourceConflict = createMemo(() => selectedResource()?.sourceConflict.value ?? false)
  const dirty = createMemo(() => selectedResource()?.dirty.value ?? false)
  const canUndo = createMemo(() => selectedResource()?.history.canUndo ?? false)
  const canRedo = createMemo(() => selectedResource()?.history.canRedo ?? false)
  const editable = () => !options.readonly() && !sourceConflict() && !sourceError()

  /** The authored JSON at a pointer, or `undefined` when absent. */
  function value(pointer: string): unknown {
    return valueAtPointer(normalized(), pointer)
  }

  function setError(pointer: string, message: string | null) {
    setErrors(draft => {
      if (message) draft[pointer] = message
      else Reflect.deleteProperty(draft, pointer)
    })
  }

  /** Apply one edit. `pointer` names the field that owns any failure. */
  async function edit(change: ParticleEffectEdit, pointer?: string): Promise<boolean> {
    if (!editable()) return false
    const resource = selectedResource()
    if (!resource) return false
    const current = generation.generation()
    const token = gesture
    const group = token?.group
    const write = token ? ++token.latest : 0
    let failed = false
    const committed = await resource.edit(
      doc => {
        // A drag queues many writes; only the newest one needs to land.
        if (token && write !== token.latest) return null
        const edits = new Edits(SharedTape.tapeOf(doc))
        if (!collectParticleEffectEdits(edits, change)) {
          failed = true
          return null
        }
        return edits.finish()
      },
      {
        historyGroup: group,
        isCurrent: () =>
          resource === selectedResource() && generation.isCurrent(current) && editable()
      }
    )
    if (failed) {
      const message = 'This change cannot be written into the existing source. Nothing changed.'
      if (pointer) setError(pointer, message)
      else resource.setEditError(message)
      return false
    }
    if (!committed) return false
    if (pointer) setError(pointer, null)
    if (!group) await options.onCommitted()
    return true
  }

  /** Write a Molang-or-number value, rejecting invalid Molang on its field. */
  function writeExpression(pointer: string, authored: string | number) {
    const error = molang.error(authored)
    if (error) {
      setError(pointer, error)
      return Promise.resolve(false)
    }
    return edit({ kind: 'set', pointer, value: authored }, pointer)
  }

  /** What a field holds, as one of the value kinds; the game's default while it is absent. */
  function read(pointer: string, fallback?: number): ParticleReadValue {
    const authored = value(pointer)
    const field = particleField(pointer)
    if (authored === undefined)
      return { value: { kind: 'fixed', value: fallback ?? field.fallback }, via: null }
    return (
      readParticleValue(authored, context(), field.reads) ?? {
        value: { kind: 'molang', source: JSON.stringify(authored) },
        via: null
      }
    )
  }

  /** Write a recognized value, or one per axis; `undefined` leaves that axis as it is. */
  async function writeValues(
    pointer: string,
    next: readonly (ParticleValue | undefined)[],
    fallback: readonly number[] = []
  ) {
    for (const entry of next) {
      const authored = entry && writeParticleValue(entry)
      const error = typeof authored === 'string' ? molang.error(authored) : null
      if (error) {
        setError(pointer, error)
        return false
      }
    }
    const current = value(pointer)
    // An absent or shorter vector is written whole: the file has no place for one axis yet.
    if (!Array.isArray(current) || current.length < next.length)
      return edit(
        {
          kind: 'set',
          pointer,
          value: next.map((entry, index) =>
            entry
              ? writeParticleValue(entry)
              : ((Array.isArray(current) ? current[index] : undefined) ?? fallback[index] ?? 0)
          )
        },
        pointer
      )
    const field = particleField(pointer)
    const edits = next.flatMap((entry, index) => {
      const at = `${pointer}/${index}`
      return entry ? [particleValueEdit(normalized(), at, field, read(at), entry)] : []
    })
    return edits.length ? edit({ kind: 'batch', edits }, pointer) : false
  }

  async function writeValue(pointer: string, next: ParticleValue) {
    const authored = writeParticleValue(next)
    const error = typeof authored === 'string' ? molang.error(authored) : null
    if (error) {
      setError(pointer, error)
      return false
    }
    return edit(
      particleValueEdit(normalized(), pointer, particleField(pointer), read(pointer), next),
      pointer
    )
  }

  /** Numbers for a vector, touching only the axes that changed. */
  function writeNumbers(pointer: string, next: readonly number[]) {
    const current = value(pointer)
    return writeValues(
      pointer,
      next.map((entry, index) =>
        Array.isArray(current) && current[index] === entry
          ? undefined
          : { kind: 'fixed', value: entry }
      ),
      next
    )
  }

  /**
   * Random sources for `count` new ranges in a field. The game asks for a
   * per-frame value again and again, so there each is one of the four numbers
   * a particle keeps, unused ones first.
   */
  function randomSlots(pointer: string, count = 1): ParticleRandomSlot[] {
    if (particleField(pointer).reads !== 'frame') return Array.from({ length: count }, () => null)
    const free = freeParticleRandomSlots(JSON.stringify(normalized() ?? ''))
    return Array.from({ length: count }, (_, index) => free[index] ?? free.at(-1) ?? 1)
  }

  /** Whether another field varies with the same per-particle random. */
  function sharesRandom(pointer: string, slot: ParticleRandomSlot): boolean {
    if (slot === null) return false
    const count = (entry: unknown) => particleRandomUses(JSON.stringify(entry ?? ''), slot)
    return count(normalized()) > count(value(pointer))
  }

  function write(pointer: string, next: unknown) {
    return edit({ kind: 'set', pointer, value: next }, pointer)
  }

  function remove(pointer: string) {
    return edit({ kind: 'unset', pointer }, pointer)
  }

  function beginGesture() {
    gesture ??= { group: `particle-gesture-${++gestureSerial}`, latest: 0 }
  }
  function endGesture() {
    gesture = null
  }

  async function undo() {
    const current = generation.generation()
    await selectedResource()?.undo({ isCurrent: () => generation.isCurrent(current) })
  }
  async function redo() {
    const current = generation.generation()
    await selectedResource()?.redo({ isCurrent: () => generation.isCurrent(current) })
  }

  async function resolveConflict(useExternal: boolean) {
    if (useExternal) generation.invalidate()
    await selectedResource()?.resolveConflict(useExternal)
  }

  return {
    root,
    source,
    parsed,
    effect,
    config,
    normalized,
    curveKeys,
    value,
    read,
    errors,
    sourceError,
    editError,
    setEditError: (message: string | null) => selectedResource()?.setEditError(message),
    sourceConflict,
    dirty,
    canUndo,
    canRedo,
    editable,
    edit,
    write,
    writeValue,
    writeValues,
    writeNumbers,
    randomSlots,
    sharesRandom,
    writeExpression,
    remove,
    beginGesture,
    endGesture,
    undo,
    redo,
    resolveConflict,
    invalidate: generation.invalidate,
    dispose: molang.clear
  }
}

export type ParticleDocument = ReturnType<typeof createParticleDocument>
