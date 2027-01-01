import { isNamespacedIdentifier as isIdentifier } from '@salplabs/ide-runtime/browser/shell'
import { isJsonObject, pathPointer, setAtPointer, valueAtPointer } from '@salplabs/json-source'
import { Edits, SharedTape } from '@salplabs/json-source/tape'
import type { JigsawGraphElement } from '@salplabs/ide-runtime/protocol'
import type { Changes, EditorDocument } from '@salplabs/pegea/document'
import { structureLocation } from './jigsawModel'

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

/** An entry of a pool or a set as the graph shows it. */
export type ShownEntry = { name: string; weight: number }

/**
 * Where in the file the entry is that somebody clicked. The graph follows the file with a delay, so
 * its places may be old, and the entry is found by what it is. Among several of the same name the
 * order counts if the others are still where they were, and else the weight.
 */
function placeOf(
  live: readonly ShownEntry[],
  shown: readonly ShownEntry[],
  meant: ShownEntry | undefined
): number {
  if (meant) {
    const placesOf = (entries: readonly ShownEntry[]) =>
      entries.flatMap(({ name }, at) => (name === meant.name ? [at] : []))
    const before = placesOf(shown).map(at => shown[at]!)
    const places = placesOf(live)
    const own = before.indexOf(meant)
    // Its own weight may be the last thing that was changed.
    const isUnmoved = (at: number, order: number) =>
      order === own || live[at]!.weight === before[order]!.weight
    if (places.length === before.length && places.every(isUnmoved)) return places[own]!

    const twins = places.filter(at => live[at]!.weight === meant.weight)
    const twinsBefore = before.filter(({ weight }) => weight === meant.weight)
    if (twins.length === twinsBefore.length) return twins[twinsBefore.indexOf(meant)]!
  }
  throw new Error('The list changed in the meantime, so nothing was done. Please try again.')
}

const objectOf = (value: unknown) => (isJsonObject(value) ? value : {})
const weightOf = (entry: Record<string, unknown>) =>
  typeof entry.weight === 'number' ? entry.weight : 1

const SINGLE = 'minecraft:single_pool_element'
const FEATURE = 'minecraft:feature_pool_element'
const EMPTY = 'minecraft:empty_pool_element'

/** A piece's name is what it places, written as in a `location`. */
export function shownPiece(element: JigsawGraphElement, behaviorPackRoot: string): ShownEntry {
  const { kind, structurePath, feature, weight } = element
  const place =
    kind === 'single' ? structureLocation(structurePath ?? '', behaviorPackRoot) : feature
  return { name: `${kind} ${place ?? ''}`, weight }
}

function livePiece(value: unknown): ShownEntry {
  const entry = objectOf(value)
  const { element_type: type = SINGLE, location, feature } = objectOf(entry.element)
  const weight = weightOf(entry)
  if (type === FEATURE) return { name: `feature ${feature ?? ''}`, weight }
  if (type === EMPTY) return { name: 'empty ', weight }
  if (type !== SINGLE) return { name: 'unsupported ', weight }
  // As the graph reads it: `demo:hall` and `demo/hall` are the same file.
  const place = `${location ?? ''}`
    .trim()
    .replaceAll(':', '/')
    .replace(/\.mcstructure$/i, '')
  return { name: `single ${place}`, weight }
}

export function placeOfPiece(
  draft: JigsawDraft,
  shown: readonly ShownEntry[],
  meant: ShownEntry | undefined
): number {
  return placeOf(listAt(draft, [POOL_ROOT, 'elements']).map(livePiece), shown, meant)
}

export function placeOfSetEntry(
  draft: JigsawDraft,
  shown: readonly ShownEntry[],
  meant: ShownEntry | undefined
): number {
  const live = listAt(draft, [SET_ROOT, 'structures']).map(value => {
    const entry = objectOf(value)
    return { name: `${entry.structure ?? ''}`, weight: weightOf(entry) }
  })
  return placeOf(live, shown, meant)
}

export function setSetField(draft: JigsawDraft, field: Path, value: unknown): void {
  setField(draft, [SET_ROOT, ...field], value)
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

export function poolElement(location: string, weight = 1): Record<string, unknown> {
  return {
    element: {
      element_type: 'minecraft:single_pool_element',
      location,
      projection: 'rigid'
    },
    weight
  }
}

/** Drawing this piece places nothing, which ends the arm there. */
export function emptyPoolElement(): Record<string, unknown> {
  return { element: { element_type: 'minecraft:empty_pool_element' }, weight: 1 }
}

export function addPoolElement(draft: JigsawDraft, element: Record<string, unknown>): void {
  listAt(draft, [POOL_ROOT, 'elements']).push(element)
}

export function removePoolElement(draft: JigsawDraft, index: number): void {
  listAt(draft, [POOL_ROOT, 'elements']).splice(index, 1)
}

export function addSetStructure(draft: JigsawDraft, identifier: string): void {
  listAt(draft, [SET_ROOT, 'structures']).push({ structure: identifier, weight: 1 })
}

export function removeSetStructure(draft: JigsawDraft, index: number): void {
  listAt(draft, [SET_ROOT, 'structures']).splice(index, 1)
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
