import { expect, it } from 'vite-plus/test'
import { Affine, Quaternion, Vector3 } from './spatial'

it('round trips scaled, translated and mirrored points through the affine inverse', () => {
  const m = new Affine().makeBasis(
    new Vector3(0, -2, 0),
    new Vector3(-3, 0, 0),
    new Vector3(0, 0, 4)
  )
  m.elements.splice(12, 3, 7, -4, 2)
  const p = new Vector3(2, -3, 4)
  expect(p.applyMatrix4(m).toArray()).toEqual([16, -8, 18])
  const q = new Quaternion().setFromRotationMatrix(m, true)
  expect(q.z).toBeCloseTo(Math.SQRT1_2)
  expect(q.w).toBeCloseTo(Math.SQRT1_2)
  expect(p.applyMatrix4(m.clone().invert()).toArray()).toEqual([2, -3, 4])
})
it('extracts half turns around each axis and handles collapsed attachments', () => {
  for (let axis = 0; axis < 3; axis++) {
    const m = new Affine()
    for (let i = 0; i < 3; i++) m.elements[i * 5] = i === axis ? 1 : -1
    const q = new Quaternion().setFromRotationMatrix(m)
    expect(q.toArray()[axis]).toBe(1)
    expect(q.length()).toBe(1)
  }
  const flat = new Affine()
  flat.elements[5] = 0
  expect(flat.invert().elements).toEqual(new Affine().elements)
})

it('inverts level transforms with XZ shear, reflection and nonzero height', () => {
  const matrix = new Affine().makeBasis(
    new Vector3(3, 0, -1),
    new Vector3(0, 1, 0),
    new Vector3(2, 0, -4)
  )
  matrix.elements.splice(12, 3, 8, -11, 5)
  const point = new Vector3(2, 3, 4)
  point.applyMatrix4(matrix).applyMatrix4(matrix.invert())
  expect(point.x).toBeCloseTo(2, 12)
  expect(point.y).toBe(3)
  expect(point.z).toBeCloseTo(4, 12)
})
