import { isNamespacedIdentifier as isIdentifier } from '@salpland/ide-runtime/browser/shell'
import {
  appendJsoncArrayItem,
  hasJsoncValue,
  pathPointer as pointer,
  removeJsoncNode,
  setJsoncPath
} from '@salpland/json-source'

export { setJsoncPath }

/** Format version written into files the jigsaw editor creates. */
export const JIGSAW_FORMAT_VERSION = '1.21.100'

function appendJsoncPath(
  source: string,
  segments: readonly (string | number)[],
  item: unknown
): string {
  const target = pointer(segments)
  if (!hasJsoncValue(source, target)) return setJsoncPath(source, segments, [item])
  const next = appendJsoncArrayItem(source, target, item)
  if (next === null) throw new Error(`Could not add to ${target}.`)
  return next
}

function removeJsoncPath(source: string, segments: readonly (string | number)[]): string {
  const next = removeJsoncNode(source, pointer(segments))
  if (next === null) throw new Error(`Could not remove ${pointer(segments)}.`)
  return next
}

export const STRUCTURE_ROOT = 'minecraft:jigsaw'
const POOL_ROOT = 'minecraft:template_pool'
export const SET_ROOT = 'minecraft:structure_set'

export function setStructureField(
  source: string,
  field: readonly (string | number)[],
  value: unknown
): string {
  return setJsoncPath(source, [STRUCTURE_ROOT, ...field], value)
}

/** Where the graph's entry is in the file: the graph leaves out entries that name no structure. */
function setStructureIndex(source: string, index: number): number {
  const entry = (at: number) => [SET_ROOT, 'structures', at]
  for (let at = 0, named = 0; hasJsoncValue(source, pointer(entry(at))); at++)
    if (hasJsoncValue(source, pointer([...entry(at), 'structure'])) && named++ === index) return at
  throw new Error('This structure is no longer in the set.')
}

export function setSetField(
  source: string,
  field: readonly (string | number)[],
  value: unknown
): string {
  const [name, index, ...rest] = field
  const path =
    name === 'structures' && typeof index === 'number'
      ? [name, setStructureIndex(source, index), ...rest]
      : field
  return setJsoncPath(source, [SET_ROOT, ...path], value)
}

export function setElementField(
  source: string,
  index: number,
  field: readonly string[],
  value: unknown
): string {
  return setJsoncPath(source, [POOL_ROOT, 'elements', index, ...field], value)
}

export function setPoolFallback(source: string, fallback: string | null): string {
  return setJsoncPath(source, [POOL_ROOT, 'fallback'], fallback || undefined)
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

export function addPoolElement(source: string, element: Record<string, unknown>): string {
  return appendJsoncPath(source, [POOL_ROOT, 'elements'], element)
}

export function removePoolElement(source: string, index: number): string {
  return removeJsoncPath(source, [POOL_ROOT, 'elements', index])
}

export function addSetStructure(source: string, identifier: string, weight = 1): string {
  return appendJsoncPath(source, [SET_ROOT, 'structures'], { structure: identifier, weight })
}

export function removeSetStructure(source: string, index: number): string {
  return removeJsoncPath(source, [SET_ROOT, 'structures', setStructureIndex(source, index)])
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
