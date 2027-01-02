import { expect, it } from 'vitest'
import {
  setGeometryField,
  createEditableGeometryPreview,
  parseGeometryDocument
} from '@salplabs/editor-model'
import type { GeometryDocument } from '@salplabs/editor-model'
import { geometryDraft, plainGeometry } from './geometryDraft'

function model(bones = 3, cubes = 1): GeometryDocument {
  return parseGeometryDocument({
    format_version: '1.12.0',
    'minecraft:geometry': [
      {
        description: { identifier: 'geometry.test' },
        bones: Array.from({ length: bones }, (_, i) => ({
          name: 'b' + i,
          cubes: Array.from({ length: cubes }, (_, c) => ({
            origin: [i, c, 0],
            size: [1, 1, 1],
            uv: [0, 0]
          }))
        }))
      }
    ]
  })!
}
const plain = (value: unknown) => JSON.parse(JSON.stringify(value))
function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    Object.freeze(value)
    Object.values(value).forEach(freeze)
  }
  return value
}

it('keeps a held bone in its new place when the list moves', () => {
  const draft = geometryDraft(freeze(model()))
  const { bones } = draft.view.geometries[0]!
  const [bone] = bones.splice(2, 1)
  bones.splice(0, 0, bone!)
  setGeometryField(bone!, 'parent', 'b1')
  expect(plain(bones).map((b: { name: string; parent?: string }) => [b.name, b.parent])).toEqual([
    ['b2', 'b1'],
    ['b0', undefined],
    ['b1', undefined]
  ])
  expect(draft.base.geometries[0]!.bones.map(b => b.name)).toEqual(['b0', 'b1', 'b2'])
})

it('does not write a removed element back into its list', () => {
  const draft = geometryDraft(freeze(model()))
  const { bones } = draft.view.geometries[0]!
  const [removed] = bones.splice(0, 1)
  setGeometryField(removed!, 'name', 'gone')
  expect(bones.map(b => b.name)).toEqual(['b1', 'b2'])
})

it('hands plain data to the viewport, which a worker can take', () => {
  const draft = geometryDraft(freeze(model()))
  const geometry = draft.view.geometries[0]!
  const preview = createEditableGeometryPreview()
  const first = preview.build(plainGeometry(geometry), undefined, geometry)
  expect(() => structuredClone(first)).not.toThrow()
  setGeometryField(geometry.bones[1]!.cubes[0]!, 'origin', [7, 8, 9])
  const change = { kind: 'cube-geometry', bone: 'b1', cube: 0 } as const
  const next = preview.build(plainGeometry(geometry), [change], geometry)
  expect(next.bones![0]).toBe(first.bones![0])
  expect(next.bones![1]).toMatchObject({ cubes: [{ origin: [7, 8, 9] }] })
})

const steps = 40
const increment = 0x6d2b79f5
// Each step draws the operation, two indices, the axis and whether to finish.
const seeds = Array.from({ length: 150 }, (_, run) => (7 + run * steps * 5 * increment) | 0)

type Element = { origin?: number[]; name?: string; pivot?: number[] }
it.each(seeds)('behaves like plain objects for held elements with seed %i', seed => {
  let state = seed
  const random = (limit: number) => {
    state = (state + increment) | 0
    let t = Math.imul(state ^ (state >>> 15), 1 | state)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) % limit
  }
  const expected = plain(model(4, 3))
  const draft = geometryDraft(freeze(model(4, 3)))
  const sides = [expected, draft.view] as GeometryDocument[]
  let held: Element[][] = [[], []]
  for (let step = 1; step <= steps; step++) {
    const [operation, i, j, axis] = [random(9), random(9), random(9), random(3)]
    const base = JSON.stringify(draft.base)
    sides.forEach((side, at) => {
      const geometry = side.geometries[0]!
      const { bones } = geometry
      const bone = bones[i % bones.length]!
      const elements = held[at]!
      const element = elements[j % elements.length]
      const cube = j % bone.cubes.length
      if (operation === 0) elements.push(bone as Element)
      else if (operation === 1 && bone.cubes.length) elements.push(bone.cubes[cube] as Element)
      else if (operation === 2 && element) {
        if (element.origin) element.origin[axis] = step
        else element.name = 'n' + step
      } else if (operation === 3 && element) {
        if (element.origin) element.origin = [step, step, step]
        else element.pivot = [step, 0, 0]
      } else if (operation === 4) {
        bones.splice(i % bones.length, 1)
        bones.splice(j % (bones.length + 1), 0, bone)
      } else if (operation === 5 && bone.cubes.length) {
        const [moved] = bone.cubes.splice(cube, 1)
        bones[(i + axis) % bones.length]!.cubes.splice(0, 0, moved!)
      } else if (operation === 6 && bone.cubes.length) {
        const first = bone.cubes[0]
        setGeometryField(
          bone,
          'cubes',
          bone.cubes.filter(entry => entry !== first)
        )
      } else if (operation === 7) {
        bone.cubes.push({ origin: [step, 0, 0], size: [2, 2, 2], uv: [0, 0] })
      } else if (operation === 8 && bones.length > 2) {
        geometry.bones = bones.filter(entry => entry !== bone)
      }
    })
    expect(plain(draft.view)).toEqual(plain(expected))
    expect(JSON.stringify(draft.base)).toBe(base)
    if (random(12) === 0) {
      draft.finish()
      expect(plain(draft.base)).toEqual(plain(expected))
      held = [[], []]
    }
  }
})
