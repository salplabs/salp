import { describe, test } from 'vite-plus/test'
import { createEditableGeometryPreview } from '../src/editableGeometryPreview'
import { createDefaultCube, type EditableGeometry } from '../src/geometryEditor'

const geometry: EditableGeometry = {
  description: { identifier: 'geometry.bench' },
  bones: Array.from({ length: 100 }, (_, index) => ({
    name: `bone_${index}`,
    cubes: Array.from({ length: 100 }, () => createDefaultCube())
  }))
}
const incremental = createEditableGeometryPreview()
incremental.build(geometry)
const full = createEditableGeometryPreview()
let value = 0

describe('10,000-cube preview UV edit', () => {
  test('full conversion', async ({ bench }) => {
    await bench('full conversion', () => {
      geometry.bones[0]!.cubes[0]!.uv = [value++ % 64, 0]
      return full.build(geometry)
    }).run({ time: 200, warmupTime: 100 })
  })
  test('incremental conversion', async ({ bench }) => {
    await bench('incremental conversion', () => {
      geometry.bones[0]!.cubes[0]!.uv = [value++ % 64, 0]
      return incremental.build(geometry, [{ kind: 'cube-uv', bone: 'bone_0', cube: 0 }])
    }).run({ time: 200, warmupTime: 100 })
  })
})
