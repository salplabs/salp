import { writeFaceUvCorners, FACE_UV_AXES, type FaceUvRect } from './cubeUv'
import { FACE_DEFINITIONS } from './geometryCompiler'
import { bedrockToViewerCubeOrigin } from './math'
import type { BedrockFace, Vec2, Vec3 } from './types'

const BLOCK = 16
const FULL_ORIGIN: Vec3 = [-8, 0, -8]
const FULL_SIZE: Vec3 = [BLOCK, BLOCK, BLOCK]

const corner = (origin: Vec3, size: Vec3, at: readonly number[]): Vec3 => {
  const start = bedrockToViewerCubeOrigin(origin, size)
  return [start[0] + at[0]! * size[0], start[1] + at[1]! * size[1], start[2] + at[2]! * size[2]]
}
const minus = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2]

/**
 * Per-face UVs that cut each face of a cube from a 16×16 block texture where
 * the face sits in the block, as vanilla blocks map: a full block's faces
 * each cover the whole texture, a slab's sides its lower half, and so on.
 * Derived from how the renderer draws a full block, so they always agree.
 */
export function blockFaceUvRects(origin: Vec3, size: Vec3): Record<BedrockFace, FaceUvRect> {
  const out = new Float64Array(8)
  return Object.fromEntries(
    FACE_DEFINITIONS.map(face => {
      const [tl, tr, bl, br] = face.corners
      writeFaceUvCorners(
        { uv: [0, 0], size: [BLOCK, BLOCK], rotation: 0, material: null },
        face.name,
        out
      )
      const full = { tl: [out[0]!, out[1]!], tr: [out[2]!, out[3]!], bl: [out[4]!, out[5]!] }
      const fullTl = corner(FULL_ORIGIN, FULL_SIZE, tl!)
      const across = minus(corner(FULL_ORIGIN, FULL_SIZE, tr!), fullTl).map(v => v / BLOCK) as Vec3
      const down = minus(corner(FULL_ORIGIN, FULL_SIZE, bl!), fullTl).map(v => v / BLOCK) as Vec3
      /** The full block's texel at a point on this face's plane. */
      const uvAt = (point: Vec3): Vec2 => {
        const offset = minus(point, fullTl)
        const s = dot(offset, across) / BLOCK
        const t = dot(offset, down) / BLOCK
        return [0, 1].map(
          axis =>
            full.tl[axis]! +
            (full.tr[axis]! - full.tl[axis]!) * s +
            (full.bl[axis]! - full.tl[axis]!) * t
        ) as Vec2
      }
      const topLeft = uvAt(corner(origin, size, tl!))
      const bottomRight = uvAt(corner(origin, size, br!))
      // Up and down draw from their far corner, so their mapping starts there.
      const rect: FaceUvRect = FACE_UV_AXES[face.name].invert
        ? {
            uv: bottomRight,
            size: [topLeft[0] - bottomRight[0], topLeft[1] - bottomRight[1]],
            rotation: 0,
            material: null
          }
        : {
            uv: topLeft,
            size: [bottomRight[0] - topLeft[0], bottomRight[1] - topLeft[1]],
            rotation: 0,
            material: null
          }
      return [face.name, rect]
    })
  ) as Record<BedrockFace, FaceUvRect>
}
