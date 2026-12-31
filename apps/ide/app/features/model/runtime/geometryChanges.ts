import type { GeometryEntry } from '@salplabs/editor-model'
import type { GeometryChange } from '@salplabs/model-viewer/editor'
import { jsonEquals } from '@salplabs/json-source/jsonEquals'

type Fields = Record<string, unknown>
function record(value: unknown): value is Fields {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
function sameExcept(a: Fields, b: Fields, skip: string) {
  for (const key in a) if (key !== skip && !jsonEquals(a[key], b[key])) return false
  for (const key in b) if (key !== skip && !Object.hasOwn(a, key)) return false
  return true
}

/** Infer only safe local edits. Ambiguous changes go through the full compiler. */
export function geometryChanges(previous: GeometryEntry, next: GeometryEntry): GeometryChange[] {
  const before = previous.bones,
    after = next.bones
  if (!before || !after || before.length !== after.length || !sameExcept(previous, next, 'bones'))
    return [{ kind: 'topology' }]
  const changes: GeometryChange[] = []
  for (let i = 0; i < before.length; i++) {
    const a = before[i],
      b = after[i]
    if (a === b) continue
    if (!record(a) || !record(b)) return [{ kind: 'topology' }]
    if (!sameExcept(a, b, 'cubes')) {
      if (
        typeof a.name !== 'string' ||
        !sameExcept(a, b, 'locators') ||
        !record(a.locators) ||
        !record(b.locators)
      )
        return [{ kind: 'topology' }]
      for (const locator in a.locators) {
        if (!Object.hasOwn(b.locators, locator)) return [{ kind: 'topology' }]
        if (!jsonEquals(a.locators[locator], b.locators[locator]))
          changes.push({ kind: 'locator', bone: a.name, locator })
        if (changes.length > 128) return [{ kind: 'topology' }]
      }
      for (const locator in b.locators)
        if (!Object.hasOwn(a.locators, locator)) return [{ kind: 'topology' }]
      continue
    }
    if (a.cubes === b.cubes) continue
    if (
      typeof a.name !== 'string' ||
      !Array.isArray(a.cubes) ||
      !Array.isArray(b.cubes) ||
      a.cubes.length !== b.cubes.length
    )
      return [{ kind: 'topology' }]
    const start = changes.length
    for (let cube = 0; cube < a.cubes.length; cube++) {
      const left: unknown = a.cubes[cube],
        right: unknown = b.cubes[cube]
      if (left === right) continue
      if (!record(left) || !record(right)) return [{ kind: 'topology' }]
      if (!sameExcept(left, right, 'uv'))
        changes.push({ kind: 'cube-geometry', bone: a.name, cube })
      else if (!jsonEquals(left.uv, right.uv)) changes.push({ kind: 'cube-uv', bone: a.name, cube })
      if (changes.length > 128) return [{ kind: 'topology' }]
    }
    if (start !== changes.length) {
      // A name-based patch cannot identify duplicate bones.
      for (let j = 0; j < before.length; j++) {
        const other = before[j]
        if (i !== j && record(other) && other.name === a.name) return [{ kind: 'topology' }]
      }
    }
  }
  return changes
}
