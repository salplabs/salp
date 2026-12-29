import { expect, it } from 'vite-plus/test'
import {
  BufferAttribute,
  Box3,
  BoxGeometry,
  Euler,
  Frustum,
  Group,
  Matrix4,
  Mesh,
  OrthographicCamera,
  PerspectiveCamera,
  Quaternion,
  Ray,
  Raycaster,
  Vector3
} from './index'

it('round trips the four editor and site rotation orders through a linked quaternion', () => {
  const node = new Group()
  for (const order of ['XYZ', 'ZYX', 'YXZ', 'ZXY'] as const) {
    node.rotation.order = order
    const rotation = new Quaternion().setFromEuler(new Euler(0.35, -0.73, 0.18, order))
    node.quaternion.copy(rotation)
    expect(node.rotation.x).toBeCloseTo(0.35, 12)
    expect(node.rotation.y).toBeCloseTo(-0.73, 12)
    expect(node.rotation.z).toBeCloseTo(0.18, 12)
    node.rotation.y += 0.1
    expect(
      node.quaternion.dot(new Quaternion().setFromEuler(new Euler(0.35, -0.63, 0.18, order)))
    ).toBeCloseTo(1, 12)
  }
})

it('projects and picks in world space with a cropped or orthographic camera', () => {
  const parent = new Group(),
    child = new Mesh(new BoxGeometry(2, 2, 2))
  parent.position.set(1, 1, 1)
  child.position.set(0, 0, -1)
  parent.add(child).updateMatrixWorld()
  const target = new Vector3(1, 1, 0)
  const perspective = new PerspectiveCamera(50, 1, 0.1, 100)
  perspective.setViewOffset(640, 480, 100, 50, 440, 380)
  for (const camera of [perspective, new OrthographicCamera(-3, 3, 3, -3, 0.1, 100)]) {
    camera.position.set(1, 1, 5)
    camera.lookAt(target)
    camera.updateMatrixWorld()
    const projected = target.clone().project(camera)
    expect(projected.clone().unproject(camera).distanceTo(target)).toBeLessThan(1e-10)
    const ray = new Raycaster()
    ray.setFromCamera(projected, camera)
    expect(ray.intersectObjects([parent])[0]?.distance).toBeCloseTo(4)
    const frustum = new Frustum().setFromProjectionMatrix(
      new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
    )
    expect(frustum.intersectsBox(new Box3().setFromObject(parent))).toBe(true)
    parent.position.x = 100
    parent.updateMatrixWorld()
    expect(frustum.intersectsBox(new Box3().setFromObject(parent))).toBe(false)
    parent.position.x = 1
    parent.updateMatrixWorld()
  }
})

it('handles parallel, degenerate and behind-camera segments', () => {
  const ray = new Ray(),
    hit = new Vector3()
  expect(ray.distanceSqToSegment(new Vector3(2, 0, -2), new Vector3(2, 0, -4), hit)).toBe(4)
  expect(ray.distanceSqToSegment(new Vector3(1, 0, 1), new Vector3(1, 0, 1), hit)).toBe(2)
  expect(ray.distanceSqToSegment(new Vector3(-1, 0, 2), new Vector3(1, 0, 2), hit)).toBe(4)
})

it('reuses a consumed span without aliasing outstanding edits or losing their base', () => {
  const values = new BufferAttribute(new Float32Array(24), 3)
  values.addUpdateRange(3, 3)
  const span = values.updateRanges[0]
  values.needsUpdate = true
  values.clearUpdateRanges()
  values.clearUpdateRanges()
  values.addUpdateRange(9, 3)
  values.needsUpdate = true
  values.addUpdateRange(18, 6)
  expect(values.updateRanges[0]).toBe(span)
  expect(values.rangeBase).toBe(1)
  expect(values.updateRanges).toEqual([
    { start: 9, count: 3 },
    { start: 18, count: 6 }
  ])
  values.clearUpdateRanges()
  expect(values.updateRanges).toHaveLength(0)
})

it('aims a camera from its effective position for automatic, manual and parented poses', () => {
  const camera = new PerspectiveCamera()
  const target = new Vector3(3, -1, 2)
  camera.position.set(1, 2, 4)
  const aim = (position: Vector3) => {
    camera.lookAt(target)
    const forward = new Vector3(0, 0, -1).applyQuaternion(camera.quaternion)
    expect(forward.distanceTo(target.clone().sub(position).normalize())).toBeLessThan(1e-10)
  }
  aim(camera.position)
  const parent = new Group()
  parent.position.set(1, 3, 7)
  parent.add(camera)
  aim(camera.position.clone().add(parent.position))
  camera.removeFromParent()
  camera.updateMatrixWorld()
  camera.matrixAutoUpdate = false
  camera.position.set(0, 0, 0)
  aim(new Vector3(1, 2, 4))
})

it('aims a level camera through all quadrants and switches back to tilted poses', () => {
  const camera = new PerspectiveCamera()
  const target = new Vector3(3, -1, 2)
  for (const [x, y, z] of [
    [0, 0, -1],
    [-1, 0, 1],
    [1, 0, 1],
    [-1, 0, -1],
    [1, 0, -1],
    [0, 2, 1]
  ] as const) {
    camera.position.set(x, y, z).add(target)
    camera.lookAt(target)
    const forward = camera.getWorldDirection(new Vector3())
    expect(forward.distanceTo(target.clone().sub(camera.position).normalize())).toBeLessThan(1e-12)
  }
  camera.up.set(1, 0, 0)
  camera.position.set(3, -1, 6)
  camera.lookAt(target)
  expect(
    new Vector3(0, 1, 0).applyQuaternion(camera.quaternion).distanceTo(camera.up)
  ).toBeLessThan(1e-12)
})

it('inverts level poses with reflection, shear, translation and singular scale', () => {
  const matrix = new Matrix4().set(-2, 0, 3, 7, 0, 1, 0, 5, 4, 0, 2, -9, 0, 0, 0, 1)
  const product = matrix.clone().invert().multiply(matrix)
  expect(product.elements).toEqual(new Matrix4().elements)
  matrix.elements[0] = 6
  expect(matrix.invert().elements).toEqual(new Matrix4().elements)
})

it('composes a joint at an offset with reflected scales and a non-unit rotation', () => {
  const values = new Float64Array(20).fill(NaN)
  const x = 0.3,
    y = -0.5,
    z = 0.7,
    w = -0.9
  values.set([11, -7, 3, -2, 0.5, 4, x, y, z, w], 10)
  const expected = [
    (1 - 2 * (y * y + z * z)) * -2,
    2 * (x * y + z * w) * -2,
    2 * (x * z - y * w) * -2,
    0,
    2 * (x * y - z * w) * 0.5,
    (1 - 2 * (x * x + z * z)) * 0.5,
    2 * (y * z + x * w) * 0.5,
    0,
    2 * (x * z + y * w) * 4,
    2 * (y * z - x * w) * 4,
    (1 - 2 * (x * x + y * y)) * 4,
    0,
    11,
    -7,
    3,
    1
  ]
  const matrix = new Matrix4()
  matrix.elements.fill(NaN)
  expect(matrix.composeColumn(values, 10).elements).toEqual(expected)
  expect(matrix.composeValues(11, -7, 3, -2, 0.5, 4, x, y, z, w).elements).toEqual(expected)
  const squared = new Matrix4().multiplyMatrices(matrix, matrix)
  expect(matrix.multiply(matrix).elements).toEqual(squared.elements)
})
