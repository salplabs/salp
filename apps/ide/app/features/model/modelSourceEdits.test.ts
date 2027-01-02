import { expect, it } from 'vitest'
import { EditorDocument } from '@salplabs/pegea/document'
import {
  setDescriptionField,
  editBones,
  editCubes,
  setGeometryField,
  parseGeometryDocument,
  serializeGeometryDocument,
  type GeometryDocument
} from '@salplabs/editor-model'
import { TapeReader } from '@salplabs/json-source/tape'
import { geometryDraft, replay } from './runtime/geometryDraft'
import { geometryEdits } from './modelSourceEdits'

function setup(source: string) {
  const document = new EditorDocument(source)
  const reader = new TapeReader(document, () => {})
  const { tape } = reader.shared
  const draft = geometryDraft(parseGeometryDocument(tape.value(0))!)
  return {
    tape,
    document,
    edit(action: (model: GeometryDocument) => void) {
      const before = draft.base
      action(draft.view)
      const fields = draft.finish()
      if (fields.length) document.apply(geometryEdits(tape, before, draft.base))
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
      setGeometryField(cube, 'size', [2, 2, 2])
    })
  ).toBe(source.replace('1,2', '7,2').replace('"bad"', '[2, 2, 2]'))
})

it('promotes only an explicitly edited opaque bones value', () => {
  const h = setup('{"minecraft:geometry":[{"bones":"opaque","untouched":true}]}')
  expect(
    h.edit(model => {
      editBones(model.geometries[0]!)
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
      else if (kind === 3) setGeometryField(bone.cubes[0]!, 'origin', [value, 0, 2])
      else if (kind === 4) setGeometryField(bone, 'mirror', !!value)
      else setGeometryField(bone, 'mirror', undefined)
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

const BONE = '{"name":"a","pivot":[1,2,3],"cubes":[{"origin":[0,0,0],"size":[1,2,3],"uv":[0,0]}]}'
it.each([
  [
    'a list',
    `{"minecraft:geometry":[{"description":{"identifier":"geometry.a"},"bones":[${BONE}]}]}`
  ],
  [
    'one object',
    `{"minecraft:geometry":{"description":{"identifier":"geometry.a"},"bones":[${BONE}]}}`
  ],
  ['an old file', `{"format_version":"1.8.0","geometry.a":{"texturewidth":32,"bones":[${BONE}]}}`]
])('writes and replays random edits of %s', async (_, source) => {
  let seed = 11
  const pick = (count: number) => {
    seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
    return Math.floor((seed / 4294967296) * count)
  }
  const document = new EditorDocument(source)
  const reader = new TapeReader(document, () => {})
  const { tape } = reader.shared
  const draft = geometryDraft(parseGeometryDocument(tape.value(0))!)
  const text = serializeGeometryDocument
  for (let i = 0; i < 400; i++) {
    const before = draft.base
    for (let step = pick(3); step >= 0; step--) {
      const geometry = draft.view.geometries[0]!
      const { bones } = geometry
      const bone = bones[pick(bones.length)]!
      const kind = pick(10)
      if (kind === 0) bones.splice(pick(bones.length + 1), 0, newBone(`n${i}${step}`))
      else if (kind === 1 && bones.length > 1)
        bones.splice(pick(bones.length), 1 + pick(2) * +(bones.length > 3))
      else if (kind === 2)
        bones.splice(pick(bones.length), 0, ...bones.splice(pick(bones.length), 1))
      else if (kind === 3) setGeometryField(bone, 'pivot', [pick(9), 0, pick(9)])
      else if (kind === 4 && bone.cubes[0]) bone.cubes[0].origin[pick(3)] = pick(9)
      else if (kind === 5) editCubes(bone).push(newBone('').cubes[0]!)
      else if (kind === 6) editCubes(bone).splice(pick(bone.cubes.length + 1), 1)
      else if (kind === 7) setGeometryField(bone, 'name', `r${i}${step}`)
      else if (kind === 8) setDescriptionField(geometry, 'texture_width', 16 * (1 + pick(4)))
      else if (bone.mirror) setGeometryField(bone, 'mirror', undefined)
      else setGeometryField(bone, 'mirror', true)
    }
    const fields = draft.finish()
    const after = draft.base
    if (fields.length) document.apply(geometryEdits(tape, before, after))
    expect(tape.isBroken).toBe(false)
    const read = parseGeometryDocument(JSON.parse(document.text.toString()))!
    expect(JSON.parse(text(read))).toEqual(JSON.parse(text(after)))
    expect(JSON.parse(text(replay(after, fields, 'undo')))).toEqual(JSON.parse(text(before)))
    expect(JSON.parse(text(replay(before, fields, 'redo')))).toEqual(JSON.parse(text(after)))
  }
})

function newBone(name: string): GeometryDocument['geometries'][number]['bones'][number] {
  return { name, pivot: [0, 1, 0], cubes: [{ origin: [1, 1, 1], size: [2, 2, 2], uv: [4, 4] }] }
}
