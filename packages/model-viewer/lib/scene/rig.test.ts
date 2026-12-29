import { Skeleton } from './skeleton'
import { expect, it } from 'vite-plus/test'
import { Bone, Group, Matrix4 } from '@salpland/scene'
import { RigPose } from './rig'

it('packs mirrored, rotated and translated poses at GPU precision without dirtying static frames', () => {
  const root = new Group()
  root.position.set(1, 2, -3)
  const bone = new Bone()
  root.add(bone)
  bone.rotation.set(0.7, -0.5, 0.3)
  bone.scale.set(-1.25, 2, 3)
  bone.position.set(-4, 7, 0.2)
  root.updateMatrixWorld(true)
  const c = Math.cos(1.3),
    s = Math.sin(1.3)
  const inverse = new Matrix4().set(c, -s, 0, 3, s, c, 0, -2, 0, 0, 1, 4, 0, 0, 0, 1)
  const rig = new RigPose([bone], [inverse.elements], root)
  const expected = new Matrix4()
    .copy(root.matrixWorld)
    .invert()
    .multiply(bone.matrixWorld)
    .multiply(inverse)
  expect(rig.boneMatrix(0, new Matrix4()).elements).toEqual(expected.elements.map(Math.fround))
  expect(rig.matrices.byteLength).toBe(48)
  expect(rig.visibility.byteLength).toBe(1)
  const version = rig.version
  rig.update()
  expect(rig.version).toBe(version)
  rig.setInverseBind(0, new Matrix4().elements)
  rig.update()
  expect(rig.version).toBe(version + 1)
  expect(rig.setVisible(0, false)).toBe(true)
  expect(rig.isVisible(0)).toBe(false)
  expect(rig.setVisible(0, true)).toBe(true)
})

it('updates hinge joints once and preserves the full rotation when a second axis moves', () => {
  const tree = new Skeleton(1)
  const joint = tree.joints[0]!
  const reference = new Bone()
  tree.add(joint)
  for (const order of ['XYZ', 'ZYX', 'YXZ', 'ZXY'] as const) {
    for (const angles of [
      [0.35, 0, 0],
      [0, -0.73, 0],
      [0, 0, 1.3],
      [0.2, 0.3, 1],
      [0, 0, 0]
    ] as const) {
      const [x, y, z] = angles
      reference.rotation.set(x, y, z, order)
      joint.rotation.set(x, y, z, order)
      expect(tree.local.count).toBe(1)
      tree.updateMatrixWorld()
      reference.updateMatrixWorld()
      for (let j = 0; j < 16; j++)
        expect(joint.matrixWorld.elements[j]).toBeCloseTo(reference.matrixWorld.elements[j]!, 12)
      joint.rotation.set(x, y, z, order)
      expect(tree.local.count).toBe(0)
    }
  }
  reference.rotation.set(0, 0.4, 0)
  joint.quaternion.setFromEuler(reference.rotation)
  expect(joint.rotation.y).toBeCloseTo(0.4, 12)
})
