import { expect, it, vi } from 'vite-plus/test'
import { Group, Matrix4 } from '@salplabs/scene'
import { BedrockModelInstance } from './bedrockModelInstance'

it('visits only changed branches and uploads only the affected skin rows', () => {
  const bones = Array.from({ length: 256 }, (_, i) => ({
    name: 'b' + i,
    parent: i === 67 ? 'b66' : undefined,
    cubes: [
      {
        origin: [0, 0, 0] as [number, number, number],
        size: [1, 1, 1] as [number, number, number],
        uv: [0, 0] as [number, number]
      }
    ]
  }))
  const model = new BedrockModelInstance({ bones })
  const rig = model.renderMeshes[0]!.rig
  const parent = model.boneMap.get('b66')!,
    child = model.boneMap.get('b67')!
  const unrelated = vi.spyOn(model.boneMap.get('b65')!, 'updateMatrixWorld')
  const update = () => {
    model.root.updateMatrixWorld(true)
    rig.update()
  }
  child.position.y = 2
  parent.position.x = 4
  update()
  expect(unrelated).not.toHaveBeenCalled()
  expect(rig.poseStart).toBe(66 * 12)
  expect(rig.poseEnd).toBe(68 * 12)
  const matrix = new Matrix4()
  expect(rig.boneMatrix(67, matrix).elements.slice(12, 15)).toEqual([4, 2, 0])
  const version = rig.version
  update()
  expect(rig.version).toBe(version)
  child.scale.z = -2
  child.rotation.y = 0.5
  update()
  expect(rig.poseStart).toBe(67 * 12)
  expect(rig.boneMatrix(67, matrix).elements).toEqual(child.matrixWorld.elements.map(Math.fround))
  model.root.position.x = 8
  update()
  expect(unrelated).toHaveBeenCalledOnce()
  expect(rig.boneMatrix(67, matrix).elements[12]).toBe(4)
  const locator = new Group()
  child.add(locator)
  locator.position.y = 1
  update()
  expect(locator.matrixWorld.elements[13]).toBe(3)
  model.updateGeometry({ bones: bones.slice(0, 200) })
  model.boneMap.get('b67')!.position.y = 7
  model.root.updateMatrixWorld(true)
  const next = model.renderMeshes[0]!.rig
  next.update()
  expect(next.boneMatrix(67, matrix).elements[13]).toBe(7)
  model.dispose()
})
