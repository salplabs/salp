import type { Mat4, Vec3 } from './types'

export const IDENTITY_MAT4: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]

export function multiplyMat4(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0)
  for (let column = 0; column < 4; column++) {
    for (let row = 0; row < 4; row++) {
      for (let i = 0; i < 4; i++) {
        out[column * 4 + row]! += a[i * 4 + row]! * b[column * 4 + i]!
      }
    }
  }
  return out as Mat4
}

export function translationMat4([x, y, z]: Vec3): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, x, y, z, 1]
}

/**
 * Map a Bedrock model-space point into the right-handed viewer basis used by
 * Three.js / Blockbench / bridge-core (reflect X).
 */
export function bedrockToViewerPosition([x, y, z]: Vec3): Vec3 {
  return [-x, y, z]
}

/**
 * Map a Bedrock cube origin (min corner) into viewer space. Mirrors the box
 * across X like Blockbench's bedrock codec: `from.x = -(origin.x + size.x)`.
 */
export function bedrockToViewerCubeOrigin(origin: Vec3, size: Vec3): Vec3 {
  return [-(origin[0] + size[0]), origin[1], origin[2]]
}

/**
 * Map a Bedrock x-then-y-then-z Euler (degrees) into the viewer basis.
 * Negates X/Y to match Blockbench and bridge-core.
 */
export function bedrockToViewerRotation([x, y, z]: Vec3): Vec3 {
  return [-x, -y, z]
}

/** Compensation applied to a Bedrock locator that opts out of inherited scale. */
export function locatorScaleCompensation(scale: Vec3): Vec3 {
  return scale.map(value => (Math.abs(value) > 1e-8 ? 1 / value : 1)) as Vec3
}

/** Right-handed ZYX Euler (degrees) as a column-major matrix. */
export function rotationMat4([x, y, z]: Vec3): Mat4 {
  const rx = (x * Math.PI) / 180,
    ry = (y * Math.PI) / 180,
    rz = (z * Math.PI) / 180
  const sx = Math.sin(rx),
    cx = Math.cos(rx),
    sy = Math.sin(ry),
    cy = Math.cos(ry),
    sz = Math.sin(rz),
    cz = Math.cos(rz)
  // Rz * Ry * Rx, column major. No intermediate axis matrices.
  return [
    cz * cy,
    sz * cy,
    -sy,
    0,
    cz * sy * sx - sz * cx,
    sz * sy * sx + cz * cx,
    cy * sx,
    0,
    cz * sy * cx + sz * sx,
    sz * sy * cx - cz * sx,
    cy * cx,
    0,
    0,
    0,
    0,
    1
  ]
}

export function pivotRotationMat4(pivot: Vec3, rotation: Vec3): Mat4 {
  return multiplyMat4(
    translationMat4(pivot),
    multiplyMat4(rotationMat4(rotation), translationMat4([-pivot[0], -pivot[1], -pivot[2]]))
  )
}

export function transformPoint(matrix: Mat4, [x, y, z]: Vec3): Vec3 {
  return [
    matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
    matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
    matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]
  ]
}

export function transformDirection(matrix: Mat4, [x, y, z]: Vec3): Vec3 {
  const result: Vec3 = [
    matrix[0] * x + matrix[4] * y + matrix[8] * z,
    matrix[1] * x + matrix[5] * y + matrix[9] * z,
    matrix[2] * x + matrix[6] * y + matrix[10] * z
  ]
  const length = Math.hypot(...result) || 1
  return result.map(value => value / length) as Vec3
}

/** Inverse of an affine rotation/translation matrix (no scale in bind poses). */
export function invertRigidMat4(matrix: Mat4): Mat4 {
  const r00 = matrix[0],
    r01 = matrix[4],
    r02 = matrix[8]
  const r10 = matrix[1],
    r11 = matrix[5],
    r12 = matrix[9]
  const r20 = matrix[2],
    r21 = matrix[6],
    r22 = matrix[10]
  const tx = matrix[12],
    ty = matrix[13],
    tz = matrix[14]
  return [
    r00,
    r01,
    r02,
    0,
    r10,
    r11,
    r12,
    0,
    r20,
    r21,
    r22,
    0,
    -(r00 * tx + r10 * ty + r20 * tz),
    -(r01 * tx + r11 * ty + r21 * tz),
    -(r02 * tx + r12 * ty + r22 * tz),
    1
  ]
}
