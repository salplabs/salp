import { expect, it } from 'vitest'
import { EditorDocument } from '@salpland/pegea/document'
import {
  parseGeometryDocument,
  promoteGeometryBones,
  promoteCubeField,
  type GeometryDocument
} from '@salpland/editor-model'
import { geometryDraft } from './runtime/geometryDraft'
import { geometryEdits, modelTape } from './modelSourceEdits'

function setup(source: string) {
  const document = new EditorDocument(source)
  const tape = modelTape(document)
  const draft = geometryDraft(parseGeometryDocument(tape.value(0))!)
  return {
    tape,
    document,
    edit(action: (model: GeometryDocument) => void) {
      const before = draft.base
      action(draft.view)
      const fields = draft.finish()
      if (fields.length) document.apply(geometryEdits(tape, before, draft.base, fields))
      expect(tape.isBroken).toBe(false)
      return document.text.toString()
    }
  }
}

it.each([
  '{"geometry.child:geometry.base":{"texturewidth":32,"bones":BONES},"geometry.base":{"bones":[]}}',
  '{"minecraft:geometry":{"bones":BONES}}',
  '{"minecraft:geometry":[{"bones":BONES},null,{"bones":[false]}]}'
])('preserves opaque neighbors in %s', template => {
  const source = template.replace(
    'BONES',
    '[false,{"name":"a","cubes":[null,{"origin":[0.0, /* preserve */ 1,2],"size":"bad","unknown":1e4}]}]'
  )
  const h = setup(source)
  expect(
    h.edit(model => {
      model.geometries[0]!.bones[1]!.cubes[1]!.origin[1] = 7
    })
  ).toBe(source.replace('1,2', '7,2'))
  expect(
    h.edit(model => {
      const cube = model.geometries[0]!.bones[1]!.cubes[1]!
      promoteCubeField(cube, 'size')
      cube.size = [2, 2, 2]
    })
  ).toBe(source.replace('1,2', '7,2').replace('"bad"', '[2, 2, 2]'))
})

it('promotes only an explicitly edited opaque bones value', () => {
  const h = setup('{"minecraft:geometry":[{"bones":"opaque","untouched":true}]}')
  expect(
    h.edit(model => {
      promoteGeometryBones(model.geometries[0]!)
    })
  ).toBe('{"minecraft:geometry":[{"bones":[],"untouched":true}]}')
})

it('matches a plain object through random structural and vector commands', () => {
  let seed = 73
  const pick = (count: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return Math.floor((seed / 4294967296) * count)
  }
  const create = (i: number) => ({
    name: 'b' + i,
    cubes: [
      {
        size: [1, 1, 1] as [number, number, number],
        origin: [0, 0, 0] as [number, number, number],
        uv: [0, 0] as [number, number]
      }
    ]
  })
  const bones = Array.from({ length: 5 }, (_, i) => create(i))
  const data = { 'minecraft:geometry': [{ bones }] }
  const h = setup(JSON.stringify(data))
  for (let i = 0; i < 500; i++) {
    const index = pick(bones.length),
      kind = pick(6),
      axis = pick(3),
      value = pick(11)
    const change = (list: GeometryDocument['geometries'][number]['bones']) => {
      const bone = list[index]!
      if (kind === 0 && list.length < 12) list.splice(index, 0, create(100 + i))
      else if (kind === 1 && list.length > 1) list.splice(index, 1)
      else if (kind === 2) bone.cubes[0]!.size[axis] = value
      else if (kind === 3) bone.cubes[0]!.origin = [value, 0, 2]
      else if (kind === 4) bone.mirror = !!value
      else delete bone.mirror
    }
    change(bones)
    const result = h.edit(model => change(model.geometries[0]!.bones))
    expect(JSON.parse(result)).toEqual(data)
  }
})

it('moves a bone with its comment and original number spelling', () => {
  const source =
    '{"minecraft:geometry":[{"bones":[\n  // first\n  {"name":"a","x":1e4},\n  {"name":"b"}\n]}]}'
  expect(
    setup(source).edit(model => {
      const bones = model.geometries[0]!.bones
      bones.push(bones.shift()!)
    })
  ).toBe(
    '{"minecraft:geometry":[{"bones":[\n  {"name":"b"},\n  // first\n  {"name":"a","x":1e4}\n]}]}'
  )
})
