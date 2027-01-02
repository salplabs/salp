import { expect, it } from 'vite-plus/test'
import { createEditableGeometryPreview } from './editableGeometryPreview'
import {
  setGeometryField,
  createDefaultBone,
  createDefaultCube,
  type EditableGeometry
} from './geometryEditor'

function fixture(): EditableGeometry {
  return {
    description: { identifier: 'geometry.test' },
    bones: [
      { ...createDefaultBone(0), name: 'root', cubes: [createDefaultCube(), createDefaultCube()] },
      { ...createDefaultBone(1), name: 'peer', cubes: [createDefaultCube()] }
    ]
  }
}

it('reuses unrelated bones and cubes and matches a full rebuild after a UV edit', () => {
  const geometry = fixture()
  const projector = createEditableGeometryPreview()
  const before = projector.build(geometry)
  setGeometryField(geometry.bones[0]!.cubes[0]!, 'uv', [8, 4])
  const next = projector.build(geometry, [{ kind: 'cube-uv', bone: 'root', cube: 0 }])
  expect(next.bones![1]).toBe(before.bones![1])
  expect((next.bones![0] as { cubes: unknown[] }).cubes[1]).toBe(
    (before.bones![0] as { cubes: unknown[] }).cubes[1]
  )
  expect(next).toEqual(createEditableGeometryPreview().build(geometry))
})

it('applies multiple pending edits together and falls back for topology changes', () => {
  const geometry = fixture()
  const projector = createEditableGeometryPreview()
  projector.build(geometry)
  setGeometryField(geometry.bones[0]!, 'pivot', [3, 2, 1])
  setGeometryField(geometry.bones[1]!.cubes[0]!, 'size', [4, 5, 6])
  expect(
    projector.build(geometry, [
      { kind: 'bone-transform', bone: 'root' },
      { kind: 'cube-geometry', bone: 'peer', cube: 0 }
    ])
  ).toEqual(createEditableGeometryPreview().build(geometry))
  geometry.bones.push(createDefaultBone(2))
  expect(projector.build(geometry, [{ kind: 'topology' }])).toEqual(
    createEditableGeometryPreview().build(geometry)
  )
})

it('rebuilds when a patch names a missing bone or cube', () => {
  const geometry = fixture()
  const projector = createEditableGeometryPreview()
  projector.build(geometry)
  setGeometryField(geometry.bones[0]!, 'name', 'renamed')
  expect(projector.build(geometry, [{ kind: 'cube-uv', bone: 'root', cube: 0 }])).toEqual(
    createEditableGeometryPreview().build(geometry)
  )
})
