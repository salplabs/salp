import { isNamespacedIdentifier as isIdentifier } from '@salpland/ide-runtime/browser/shell'
import { isJsonObject, pathPointer, setAtPointer, valueAtPointer } from '@salpland/json-source'
import { Edits, SharedTape } from '@salpland/json-source/tape'
import type { Changes, EditorDocument } from '@salpland/pegea/document'

/** Format version written into files the jigsaw editor creates. */
export const JIGSAW_FORMAT_VERSION = '1.21.100'

export const STRUCTURE_ROOT = 'minecraft:jigsaw'
const POOL_ROOT = 'minecraft:template_pool'
export const SET_ROOT = 'minecraft:structure_set'

/** What a worldgen file says, to be changed in place. */
export type JigsawDraft = Record<string, unknown>
type Path = readonly (string | number)[]

/** The changes to an open document that turn what it says into what `write` makes of it. */
export function editJigsawDocument(
  document: EditorDocument,
  write: (draft: JigsawDraft) => void
): Changes {
  const tape = SharedTape.tapeOf(document)
  const draft = tape.isBroken || !tape.count ? null : tape.value(0)
  if (!isJsonObject(draft)) throw new Error('This file is not a JSON object.')
  write(draft)
  const edits = new Edits(tape)
  edits.writeDifference(0, tape.value(0), draft)
  return edits.finish()
}

/** Sets a value with everything on the way there, or removes it with `undefined`. */
export function setField(draft: JigsawDraft, path: Path, value: unknown): void {
  const pointer = pathPointer(path)
  if (!setAtPointer(draft, pointer, value)) throw new Error(`Could not write ${pointer}.`)
}

/** The list at a path, which is empty if there is none. */
function listAt(draft: JigsawDraft, path: Path): unknown[] {
  const pointer = pathPointer(path)
  if (valueAtPointer(draft, pointer) === undefined) setField(draft, path, [])
  const list = valueAtPointer(draft, pointer)
  if (!Array.isArray(list)) throw new Error(`${pointer} is not a list.`)
  return list
}

export function setStructureField(draft: JigsawDraft, field: Path, value: unknown): void {
  setField(draft, [STRUCTURE_ROOT, ...field], value)
}

/** Where the graph's entry is in the file: the graph leaves out entries that name no structure. */
function setStructureIndex(draft: JigsawDraft, index: number): number {
  const named = [...listAt(draft, [SET_ROOT, 'structures']).entries()].filter(
    ([, entry]) => isJsonObject(entry) && 'structure' in entry
  )
  if (!named[index]) throw new Error('This structure is no longer in the set.')
  return named[index][0]
}

export function setSetField(draft: JigsawDraft, field: Path, value: unknown): void {
  const [name, index, ...rest] = field
  const path =
    name === 'structures' && typeof index === 'number'
      ? [name, setStructureIndex(draft, index), ...rest]
      : field
  setField(draft, [SET_ROOT, ...path], value)
}

export function setElementField(
  draft: JigsawDraft,
  index: number,
  field: readonly string[],
  value: unknown
): void {
  setField(draft, [POOL_ROOT, 'elements', index, ...field], value)
}

export function setPoolFallback(draft: JigsawDraft, fallback: string | null): void {
  setField(draft, [POOL_ROOT, 'fallback'], fallback || undefined)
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

export function addPoolElement(draft: JigsawDraft, element: Record<string, unknown>): void {
  listAt(draft, [POOL_ROOT, 'elements']).push(element)
}

export function removePoolElement(draft: JigsawDraft, index: number): void {
  listAt(draft, [POOL_ROOT, 'elements']).splice(index, 1)
}

export function addSetStructure(draft: JigsawDraft, identifier: string, weight = 1): void {
  listAt(draft, [SET_ROOT, 'structures']).push({ structure: identifier, weight })
}

export function removeSetStructure(draft: JigsawDraft, index: number): void {
  listAt(draft, [SET_ROOT, 'structures']).splice(setStructureIndex(draft, index), 1)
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
