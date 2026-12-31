import { isNamespacedIdentifier as isIdentifier } from '@salpland/ide-runtime/browser/shell'
import { pathPointer as pointer } from '@salpland/json-source'
import { ARRAY, NONE, OBJECT, SharedTape, TapeEditor, type Lines } from '@salpland/json-source/tape'
import type { Changes, EditorDocument } from '@salpland/pegea/document'

/** Format version written into files the jigsaw editor creates. */
export const JIGSAW_FORMAT_VERSION = '1.21.100'

export const STRUCTURE_ROOT = 'minecraft:jigsaw'
const POOL_ROOT = 'minecraft:template_pool'
export const SET_ROOT = 'minecraft:structure_set'

/** Collects Jigsaw edits directly against an open document's shared tape. */
export function editJigsawDocument(
  document: EditorDocument,
  write: (editor: TapeEditor) => void
): Changes {
  const shared = SharedTape.of(document)
  shared.catchUp()
  const editor = new TapeEditor(shared.tape)
  write(editor)
  return editor.finish()
}

export function setTapePath<T extends Lines>(
  editor: TapeEditor<T>,
  segments: readonly (string | number)[],
  value: unknown
): void {
  if (!editor.setPath(segments, value)) throw new Error(`Could not write ${pointer(segments)}.`)
}

function appendTapePath<T extends Lines>(
  editor: TapeEditor<T>,
  segments: readonly (string | number)[],
  item: unknown
): void {
  if (!editor.appendAtPath(segments, item))
    throw new Error(`Could not add to ${pointer(segments)}.`)
}

function removeTapePath<T extends Lines>(
  editor: TapeEditor<T>,
  segments: readonly (string | number)[]
): void {
  const entry = editor.findPath(segments)
  if (entry === NONE || !editor.remove(entry))
    throw new Error(`Could not remove ${pointer(segments)}.`)
}

export function setStructureField<T extends Lines>(
  editor: TapeEditor<T>,
  field: readonly (string | number)[],
  value: unknown
): void {
  setTapePath(editor, [STRUCTURE_ROOT, ...field], value)
}

/** Where the graph's entry is in the file: the graph leaves out entries that name no structure. */
function setStructureIndex<T extends Lines>(editor: TapeEditor<T>, index: number): number {
  const { tape } = editor
  const list = editor.findPath([SET_ROOT, 'structures'])
  if (list !== NONE && tape.kind(list) === ARRAY) {
    let at = 0
    let named = 0
    for (let entry = list + 1; entry < tape.after(list); entry = tape.after(entry), at++) {
      if (
        tape.kind(entry) === OBJECT &&
        tape.named(entry, 'structure') !== NONE &&
        named++ === index
      )
        return at
    }
  }
  throw new Error('This structure is no longer in the set.')
}

export function setSetField<T extends Lines>(
  editor: TapeEditor<T>,
  field: readonly (string | number)[],
  value: unknown
): void {
  const [name, index, ...rest] = field
  const path =
    name === 'structures' && typeof index === 'number'
      ? [name, setStructureIndex(editor, index), ...rest]
      : field
  setTapePath(editor, [SET_ROOT, ...path], value)
}

export function setElementField<T extends Lines>(
  editor: TapeEditor<T>,
  index: number,
  field: readonly string[],
  value: unknown
): void {
  setTapePath(editor, [POOL_ROOT, 'elements', index, ...field], value)
}

export function setPoolFallback<T extends Lines>(
  editor: TapeEditor<T>,
  fallback: string | null
): void {
  setTapePath(editor, [POOL_ROOT, 'fallback'], fallback || undefined)
}

export function poolElement(
  location: string,
  weight = 1,
  processors?: string | null
): Record<string, unknown> {
  return {
    element: {
      element_type: 'minecraft:single_pool_element',
      location,
      ...(processors ? { processors } : {}),
      projection: 'rigid'
    },
    weight
  }
}

/** Drawing this piece places nothing, which ends the arm there. */
export function emptyPoolElement(weight = 1): Record<string, unknown> {
  return { element: { element_type: 'minecraft:empty_pool_element' }, weight }
}

export function addPoolElement<T extends Lines>(
  editor: TapeEditor<T>,
  element: Record<string, unknown>
): void {
  appendTapePath(editor, [POOL_ROOT, 'elements'], element)
}

export function removePoolElement<T extends Lines>(editor: TapeEditor<T>, index: number): void {
  removeTapePath(editor, [POOL_ROOT, 'elements', index])
}

export function addSetStructure<T extends Lines>(
  editor: TapeEditor<T>,
  identifier: string,
  weight = 1
): void {
  appendTapePath(editor, [SET_ROOT, 'structures'], { structure: identifier, weight })
}

export function removeSetStructure<T extends Lines>(editor: TapeEditor<T>, index: number): void {
  removeTapePath(editor, [SET_ROOT, 'structures', setStructureIndex(editor, index)])
}

export function newPoolSource(
  identifier: string,
  elements: Record<string, unknown>[] = []
): string {
  return `${JSON.stringify(
    {
      format_version: JIGSAW_FORMAT_VERSION,
      [POOL_ROOT]: {
        description: { identifier },
        elements
      }
    },
    null,
    2
  )}\n`
}

/** Pool file path for an identifier: `demo:halls/east` → `…/template_pools/halls/east.json`. */
export function poolPathFor(
  behaviorPackRoot: string,
  identifier: string,
  folder = 'template_pools'
): string {
  const name =
    (identifier.includes(':') ? identifier.slice(identifier.indexOf(':') + 1) : identifier)
      .replace(/[^a-z0-9_/.-]+/gi, '_')
      .replace(/^\/+|\/+$/g, '') || 'pool'
  const root = behaviorPackRoot.replace(/\/+$/, '')
  return `${root ? `${root}/` : ''}worldgen/${folder}/${name}.json`
}

/** A structure or pool identifier: `namespace:name`, where the name may contain `/`. */
export function isNamespacedIdentifier(value: string): boolean {
  return isIdentifier(value, { paths: true })
}
