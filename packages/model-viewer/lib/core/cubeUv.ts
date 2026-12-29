import type { ICubeSchema, IUVConfig, IUVObj } from '../Schema/Model'
import type { BedrockFace, CompilerDiagnostic, Vec2, Vec3 } from './types'

/**
 * How a cube's faces take their texture: the one place that reads box and
 * per-face UVs, used by the compiler, the studio's UV map, the template
 * generator and the agent's texture tools.
 *
 * Every face comes back in per-face terms (`uv`, `uv_size`, quarter turns,
 * material instance), whatever the cube authored. A box-UV face is the
 * per-face mapping that draws exactly the same texels, so editors can treat
 * both alike and convert between them without changing a pixel.
 */
export type FaceUvRect = {
  uv: Vec2
  size: Vec2
  /** Clockwise quarter turns, 0–3. */
  rotation: number
  material: string | null
}

/** The texels a face covers and whether they are drawn flipped. */
export type FaceUvRegion = {
  x: number
  y: number
  width: number
  height: number
  flipX: boolean
  flipY: boolean
}

/**
 * The cube axes a face's width and height run along, and whether a per-face
 * mapping is drawn turned half way (Bedrock draws up and down per-face UVs
 * from their far corner).
 */
export const FACE_UV_AXES: Readonly<
  Record<BedrockFace, { width: 0 | 2; height: 1 | 2; invert: boolean }>
> = {
  west: { width: 2, height: 1, invert: false },
  east: { width: 2, height: 1, invert: false },
  down: { width: 0, height: 2, invert: true },
  up: { width: 0, height: 2, invert: true },
  north: { width: 0, height: 1, invert: false },
  south: { width: 0, height: 1, invert: false }
}

export const UV_FACES: readonly BedrockFace[] = ['north', 'east', 'south', 'west', 'up', 'down']

/** A face's size in texels on a cube of `size`, as a fresh per-face mapping takes it. */
export function faceUvSize(size: Vec3, face: BedrockFace): Vec2 {
  const axes = FACE_UV_AXES[face]
  return [Math.abs(size[axes.width]), Math.abs(size[axes.height])]
}

/**
 * Bedrock box-UV unwrap size. Sizes are floored like the game: an axis under
 * one texel adds nothing.
 */
export function boxUvSpan(size: Vec3): Vec2 {
  const width = Math.floor(Math.abs(size[0]))
  const height = Math.floor(Math.abs(size[1]))
  const depth = Math.floor(Math.abs(size[2]))
  return [2 * width + 2 * depth, depth + height]
}

/**
 * Canonical logical-texel rectangle for a Bedrock box-UV face, as the game
 * reads it from its top-left corner (negative sizes run left or up).
 */
export function getBedrockBoxUvFaceRect(
  start: Vec2,
  size: Vec3,
  face: BedrockFace,
  mirror = false
): { origin: Vec2; size: Vec2 } {
  const width = Math.floor(Math.abs(size[0]))
  const height = Math.floor(Math.abs(size[1]))
  const depth = Math.floor(Math.abs(size[2]))
  const su = start[0]
  const sv = start[1]
  if (mirror) {
    switch (face) {
      case 'east':
        return { origin: [su + depth * 2 + width, sv + depth], size: [-depth, height] }
      case 'west':
        return { origin: [su + depth, sv + depth], size: [-depth, height] }
      case 'up':
        return { origin: [su + depth, sv + depth], size: [width, -depth] }
      case 'down':
        return { origin: [su + depth + width, sv], size: [width, depth] }
      case 'south':
        return { origin: [su + depth * 2 + width * 2, sv + depth], size: [-width, height] }
      case 'north':
        return { origin: [su + depth + width, sv + depth], size: [-width, height] }
    }
  }
  switch (face) {
    case 'east':
      return { origin: [su, sv + depth], size: [depth, height] }
    case 'west':
      return { origin: [su + depth + width, sv + depth], size: [depth, height] }
    case 'up':
      return { origin: [su + depth + width, sv + depth], size: [-width, -depth] }
    case 'down':
      return { origin: [su + depth + width * 2, sv], size: [-width, depth] }
    case 'south':
      return { origin: [su + depth * 2 + width, sv + depth], size: [width, height] }
    case 'north':
      return { origin: [su + depth, sv + depth], size: [width, height] }
  }
}

/** A box-UV cube's six faces as the per-face mappings that draw the same texels. */
export function boxUvFaceRects(
  start: Vec2,
  size: Vec3,
  mirror = false
): Record<BedrockFace, FaceUvRect> {
  const width = Math.floor(Math.abs(size[0]))
  const height = Math.floor(Math.abs(size[1]))
  const depth = Math.floor(Math.abs(size[2]))
  const su = start[0]
  const sv = start[1]
  const x1 = su + depth
  const x2 = x1 + width
  const x3 = x2 + depth
  const y1 = sv + depth
  // Up and down draw per-face mappings from the far corner, so the
  // equivalent mapping starts where the box region ends.
  if (mirror) {
    return {
      north: { uv: [x2, y1], size: [-width, height], rotation: 0, material: null },
      east: { uv: [x3, y1], size: [-depth, height], rotation: 0, material: null },
      south: { uv: [x3 + width, y1], size: [-width, height], rotation: 0, material: null },
      west: { uv: [x1, y1], size: [-depth, height], rotation: 0, material: null },
      up: { uv: [x2, sv], size: [-width, depth], rotation: 0, material: null },
      down: { uv: [x2 + width, y1], size: [-width, -depth], rotation: 0, material: null }
    }
  }
  return {
    north: { uv: [x1, y1], size: [width, height], rotation: 0, material: null },
    east: { uv: [su, y1], size: [depth, height], rotation: 0, material: null },
    south: { uv: [x3, y1], size: [width, height], rotation: 0, material: null },
    west: { uv: [x2, y1], size: [depth, height], rotation: 0, material: null },
    up: { uv: [x1, sv], size: [width, depth], rotation: 0, material: null },
    down: { uv: [x2, y1], size: [width, -depth], rotation: 0, material: null }
  }
}

const finite = (value: unknown, fallback: number) =>
  typeof value === 'number' && Number.isFinite(value) ? value : fallback

/** Quarter turns of a `uv_rotation`, or null when it is not a 90° step. */
export function uvQuarterTurns(value: unknown): number | null {
  if (value == null || value === 0) return 0
  const rotation = Number(value)
  if (!Number.isFinite(rotation)) return null
  const turns = Math.round(rotation / 90)
  if (Math.abs(rotation / 90 - turns) > 1e-8) return null
  return ((turns % 4) + 4) % 4
}

/** One authored per-face mapping on a cube of `size`. */
export function perFaceUvRect(config: IUVConfig, size: Vec3, face: BedrockFace): FaceUvRect {
  const axes = FACE_UV_AXES[face]
  return {
    uv: [finite(config.uv?.[0], 0), finite(config.uv?.[1], 0)],
    size: [
      finite(config.uv_size?.[0], Math.abs(size[axes.width])),
      finite(config.uv_size?.[1], Math.abs(size[axes.height]))
    ],
    rotation: uvQuarterTurns(config.uv_rotation) ?? 0,
    material: typeof config.material_instance === 'string' ? config.material_instance : null
  }
}

/**
 * Every face a cube draws, in per-face terms. A per-face cube draws only the
 * faces it names. `mirror` is what the cube inherits from its bone.
 */
export function cubeFaceUvRects(
  cube: Pick<ICubeSchema, 'size' | 'uv' | 'mirror'>,
  inheritedMirror = false,
  report?: { diagnostics: CompilerDiagnostic[]; bone: string; cube: number }
): Partial<Record<BedrockFace, FaceUvRect>> {
  const rawSize = cube.size
  const size: Vec3 = [finite(rawSize?.[0], 0), finite(rawSize?.[1], 0), finite(rawSize?.[2], 0)]
  const authored = cube.uv ?? [0, 0]
  if (Array.isArray(authored))
    return boxUvFaceRects(
      [finite(authored[0], 0), finite(authored[1], 0)],
      size,
      cube.mirror ?? inheritedMirror
    )
  const faces: Partial<Record<BedrockFace, FaceUvRect>> = {}
  for (let i = 0; i < UV_FACES.length; i++) {
    const face = UV_FACES[i]!
    const config = (authored as IUVObj)[face]
    // A face that is not an object (left out, or `null`) is not drawn.
    if (!config || typeof config !== 'object') continue
    if (report && uvQuarterTurns(config.uv_rotation) === null)
      report.diagnostics.push({
        code: 'invalid-uv-rotation',
        message: `UV rotation on ${report.bone} cube ${report.cube} ${face} must be a 90-degree step`,
        bone: report.bone,
        cube: report.cube,
        face
      })
    faces[face] = perFaceUvRect(config, size, face)
  }
  return faces
}

/** The texels a face mapping covers, and whether the face shows them flipped. */
export function faceUvRegion(rect: FaceUvRect, face: BedrockFace): FaceUvRegion {
  const invert = FACE_UV_AXES[face].invert
  return {
    x: Math.min(rect.uv[0], rect.uv[0] + rect.size[0]),
    y: Math.min(rect.uv[1], rect.uv[1] + rect.size[1]),
    width: Math.abs(rect.size[0]),
    height: Math.abs(rect.size[1]),
    flipX: invert ? rect.size[0] > 0 : rect.size[0] < 0,
    flipY: invert ? rect.size[1] > 0 : rect.size[1] < 0
  }
}

/**
 * Write a face UV rectangle's four corner UVs (texels; TL, TR, BL, BR as seen
 * from outside the cube) directly into `out` starting at `offset`, without
 * allocating intermediate objects.
 */
export function writeUvRectCorners(
  u: number,
  v: number,
  width: number,
  height: number,
  invert: boolean,
  rotation: number,
  out: Float32Array | Float64Array,
  offset = 0
): void {
  const x = invert ? u + width : u,
    y = invert ? v + height : v
  const right = invert ? u : u + width,
    bottom = invert ? v : v + height
  const turns = rotation > 0 ? rotation & 3 : 0
  if (!turns) return rectangle(out, offset, x, y, right, bottom)
  if (turns === 2) return rectangle(out, offset, right, bottom, x, y)
  const left = turns === 1 ? x : right,
    top = turns === 1 ? bottom : y
  out[offset] = out[offset + 2] = left
  out[offset + 4] = out[offset + 6] = turns === 1 ? right : x
  out[offset + 1] = out[offset + 5] = top
  out[offset + 3] = out[offset + 7] = turns === 1 ? y : bottom
}

function rectangle(
  out: Float32Array | Float64Array,
  offset: number,
  x: number,
  y: number,
  right: number,
  bottom: number
) {
  out[offset] = out[offset + 4] = x
  out[offset + 1] = out[offset + 3] = y
  out[offset + 2] = out[offset + 6] = right
  out[offset + 5] = out[offset + 7] = bottom
}

/**
 * Write all 6 faces' corner UVs (48 values; 8 per face in `FACE_DIRECTIONS`
 * order: west, east, down, up, north, south) for a box-UV cube directly into
 * `out` starting at `offset`, without allocating intermediate objects.
 */
export function writeBoxFaceUvCorners(
  startU: number,
  startV: number,
  sizeX: number,
  sizeY: number,
  sizeZ: number,
  mirror: boolean,
  out: Float32Array | Float64Array,
  offset = 0
): void {
  const w = Math.floor(Math.abs(sizeX))
  const h = Math.floor(Math.abs(sizeY))
  const d = Math.floor(Math.abs(sizeZ))
  const x0 = startU
  const x1 = startU + d
  const x2 = x1 + w
  const x3 = x2 + d
  const x4 = x3 + w
  const x2w = x2 + w
  const y0 = startV
  const y1 = startV + d
  const y2 = y1 + h
  // Keep the original addition order even for fractional or very large origins.
  rectangle(out, offset, mirror ? x1 : x2, y1, mirror ? x0 : x3, y2)
  rectangle(out, offset + 8, mirror ? x3 : x0, y1, mirror ? x2 : x1, y2)
  rectangle(out, offset + 16, mirror ? x2 : x2w, y0, mirror ? x2w : x2, y1)
  rectangle(out, offset + 24, mirror ? x1 : x2, y1, mirror ? x2 : x1, y0)
  rectangle(out, offset + 32, mirror ? x2 : x1, y1, mirror ? x1 : x2, y2)
  rectangle(out, offset + 40, mirror ? x4 : x3, y1, mirror ? x3 : x4, y2)
}

/**
 * Write a face mapping's four corner UVs (texels; TL, TR, BL, BR as seen from
 * outside the cube) into `out`.
 */
export function writeFaceUvCorners(rect: FaceUvRect, face: BedrockFace, out: Float64Array) {
  writeUvRectCorners(
    rect.uv[0],
    rect.uv[1],
    rect.size[0],
    rect.size[1],
    FACE_UV_AXES[face].invert,
    rect.rotation,
    out,
    0
  )
}

/**
 * The box-UV origin (and mirror) that draws exactly these faces, or null when
 * the faces are not a box unwrap. Tries the inherited mirror first so a
 * conversion only writes `mirror` when it must.
 */
export function boxUvFromFaces(
  faces: Partial<Record<BedrockFace, FaceUvRect>>,
  size: Vec3,
  inheritedMirror = false
): { uv: Vec2; mirror: boolean } | null {
  const north = faces.north
  if (!north || UV_FACES.some(face => !faces[face])) return null
  for (const mirror of [inheritedMirror, !inheritedMirror]) {
    const probe = boxUvFaceRects([0, 0], size, mirror).north
    const start: Vec2 = [north.uv[0] - probe.uv[0], north.uv[1] - probe.uv[1]]
    const box = boxUvFaceRects(start, size, mirror)
    const same = UV_FACES.every(face => {
      const a = faces[face]!
      const b = box[face]
      return (
        a.rotation === 0 &&
        a.material === null &&
        a.uv[0] === b.uv[0] &&
        a.uv[1] === b.uv[1] &&
        a.size[0] === b.size[0] &&
        a.size[1] === b.size[1]
      )
    })
    if (same) return { uv: start, mirror }
  }
  return null
}
