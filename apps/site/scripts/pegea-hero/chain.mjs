import { Object3D, Quaternion, Vector3 } from '@salplabs/scene'
import { spline } from './geometry.mjs'

const TURN = Math.PI * 2

/** Half of a salp's outline from its front to its back: a barrel with an opening at both ends. */
export const outline = spline(
  [
    [0.2, -1],
    [0.34, -0.93],
    [0.45, -0.55],
    [0.49, 0],
    [0.44, 0.5],
    [0.3, 0.88],
    [0.13, 1.02]
  ].map(([x, y]) => new Vector3(x, y, 0))
)

/**
 * Hangs `count` salps on a path. `sizeAt` and `spacingAt` get how far along it a salp is, from 0
 * to 1. Returns the matrices of the bodies and of their guts, and the middle of each salp.
 */
export function chain(path, count, sizeAt, spacingAt) {
  const places = []
  for (let along = 0.004, total = path.length; places.length < count;) {
    places.push(along)
    along += (spacingAt(along) * sizeAt(along)) / total
  }
  const longest = places.at(-1)
  places.forEach((along, index) => (places[index] = (along / longest) * 0.995))

  const bodies = []
  const guts = []
  const middles = []
  const UP = new Vector3(0, 1, 0)
  const salp = new Object3D()
  const gut = new Object3D()
  places.forEach((along, index) => {
    const point = path.point(along)
    const tangent = path.tangent(along)
    const wave = -Math.sin((TURN * index) / 11)
    point.y += wave * 0.2
    point.x += Math.cos((TURN * index) / 14) * 0.12
    // They hang side by side, each a little turned against the next.
    const across = new Vector3().crossVectors(tangent, UP).normalize()
    const lean = UP.clone()
      .applyQuaternion(
        new Quaternion().setFromAxisAngle(
          tangent,
          0.45 + Math.sin(index * 0.5) * 0.18 + wave * 0.12
        )
      )
      .addScaledVector(tangent, 0.55)
      .addScaledVector(across, 0.15)
      .normalize()
    salp.position.copy(point)
    salp.quaternion.setFromUnitVectors(UP, lean)
    // They swim by squeezing water out of their back, one after the other.
    const squeeze = 1 - 0.09 * Math.max(0, -Math.sin((TURN * index) / 9))
    const size = sizeAt(along)
    salp.scale.set(size * squeeze, size * (2 - squeeze), size * squeeze)
    salp.updateMatrix()
    bodies.push(...salp.matrix.elements)
    gut.position.set(0, 0.62, 0).applyMatrix4(salp.matrix)
    gut.scale.setScalar(size)
    gut.updateMatrix()
    guts.push(...gut.matrix.elements)
    middles.push(point)
  })
  return { bodies, guts, middles }
}
