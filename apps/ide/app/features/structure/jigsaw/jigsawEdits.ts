import { isNamespacedIdentifier as isIdentifier } from '@salpland/ide-runtime/browser/shell'
import {
  type Jsonc,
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
  file: Jsonc,
  segments: readonly (string | number)[],
  item: unknown
): Jsonc {
  const target = pointer(segments)
  if (!hasJsoncValue(file, target)) return setJsoncPath(file, segments, [item])
  const next = appendJsoncArrayItem(file, target, item)
  if (next === null) throw new Error(`Could not add to ${target}.`)
  return next
}

function removeJsoncPath(file: Jsonc, segments: readonly (string | number)[]): Jsonc {
  const next = removeJsoncNode(file, pointer(segments))
  if (next === null) throw new Error(`Could not remove ${pointer(segments)}.`)
  return next
}

export const STRUCTURE_ROOT = 'minecraft:jigsaw'
const POOL_ROOT = 'minecraft:template_pool'
export const SET_ROOT = 'minecraft:structure_set'

export function setStructureField(
  file: Jsonc,
  field: readonly (string | number)[],
  value: unknown
): Jsonc {
  return setJsoncPath(file, [STRUCTURE_ROOT, ...field], value)
}

/** Where the graph's entry is in the file: the graph leaves out entries that name no structure. */
function setStructureIndex(file: Jsonc, index: number): number {
  const entry = (at: number) => [SET_ROOT, 'structures', at]
  for (let at = 0, named = 0; hasJsoncValue(file, pointer(entry(at))); at++)
    if (hasJsoncValue(file, pointer([...entry(at), 'structure'])) && named++ === index) return at
  throw new Error('This structure is no longer in the set.')
}

export function setSetField(
  file: Jsonc,
  field: readonly (string | number)[],
  value: unknown
): Jsonc {
  const [name, index, ...rest] = field
  const path =
    name === 'structures' && typeof index === 'number'
      ? [name, setStructureIndex(file, index), ...rest]
      : field
  return setJsoncPath(file, [SET_ROOT, ...path], value)
}

export function setElementField(
  file: Jsonc,
  index: number,
  field: readonly string[],
  value: unknown
): Jsonc {
  return setJsoncPath(file, [POOL_ROOT, 'elements', index, ...field], value)
}

export function setPoolFallback(file: Jsonc, fallback: string | null): Jsonc {
  return setJsoncPath(file, [POOL_ROOT, 'fallback'], fallback || undefined)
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

export function addPoolElement(file: Jsonc, element: Record<string, unknown>): Jsonc {
  return appendJsoncPath(file, [POOL_ROOT, 'elements'], element)
}

export function removePoolElement(file: Jsonc, index: number): Jsonc {
  return removeJsoncPath(file, [POOL_ROOT, 'elements', index])
}

export function addSetStructure(file: Jsonc, identifier: string, weight = 1): Jsonc {
  return appendJsoncPath(file, [SET_ROOT, 'structures'], { structure: identifier, weight })
}

export function removeSetStructure(file: Jsonc, index: number): Jsonc {
  return removeJsoncPath(file, [SET_ROOT, 'structures', setStructureIndex(file, index)])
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
