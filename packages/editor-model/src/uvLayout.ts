import { FACE_NAMES, type FaceName } from './geometrySchema'
import { boxUvSpan, faceUvRegion, faceUvSize } from '@salplabs/model-viewer/core'
import {
  cloneGeometryDocument,
  isFaceUv,
  promoteCubeField,
  promoteFaceField,
  promoteGeometryDescriptionField,
  type EditableGeometry,
  type FaceUv,
  type Vec2
} from './geometryEditor'
import { cubeUvRects } from './uvEdits'

/** A rectangle of texels. */
type UvRect = { x: number; y: number; width: number; height: number }
/** Texels that move: the rectangle at `from` lands with its top-left at `to`. */
export type UvMove = { from: UvRect; to: Vec2 }

/** Pixels as the template and paint moves read and write them (an `ImageData` fits). */
export type UvPixels = { width: number; height: number; data: Uint8ClampedArray }

export type UvTemplateOptions = {
  /** Texels kept clear around each piece. */
  padding?: number
  /** Round the texture up to powers of two. */
  powerOfTwo?: boolean
  /** Faces that showed the same texels keep sharing them. */
  shareIdentical?: boolean
  /** A fixed texture width; otherwise the layout picks one. */
  textureWidth?: number
}

export type UvTemplate = {
  geometry: EditableGeometry
  textureWidth: number
  textureHeight: number
  /** Where each piece's old texels go, to carry existing paint into the layout. */
  moves: UvMove[]
}

/** One piece the layout places: a box-UV cube's whole unwrap, or a per-face face. */
type Island = { rect: UvRect; places: ((at: Vec2) => void)[] }

const nextPowerOfTwo = (value: number) =>
  Math.max(16, 2 ** Math.ceil(Math.log2(Math.max(1, value))))

// Automatic edits must not promote a fallback mapping over unsupported source data.
function hasRawUv(entry: FaceUv) {
  return (
    entry.rawValue !== undefined ||
    entry.rawFields?.uv !== undefined ||
    entry.rawFields?.uv_size !== undefined
  )
}

/**
 * Lay out every cube's UVs without overlaps: each box-UV cube's unwrap and
 * each per-face face is placed on shelves, tallest first, and the texture is
 * sized to fit. Flips, turns and material instances stay as they were; only
 * where the pieces sit changes. The moves carry the old texels along.
 * Return null if an unsupported mapping would leave paint behind.
 */
export function layoutUvTemplate(
  source: EditableGeometry,
  options: UvTemplateOptions = {}
): UvTemplate | null {
  const padding = Math.max(0, options.padding ?? 1)
  const geometry = cloneGeometryDocument({
    formatVersion: '1.12.0',
    geometries: [source],
    extras: {},
    legacy: false
  }).geometries[0]!

  const islands: Island[] = []
  const shared = new Map<string, Island>()
  const add = (rect: UvRect, place: (at: Vec2) => void) => {
    const key = `${rect.x},${rect.y},${rect.width},${rect.height}`
    const same = options.shareIdentical ? shared.get(key) : undefined
    if (same) return void same.places.push(place)
    const island: Island = { rect, places: [place] }
    islands.push(island)
    shared.set(key, island)
  }
  for (const bone of geometry.bones)
    for (const cube of bone.cubes) {
      if (cube.rawValue !== undefined || cube.rawFields?.uv !== undefined) return null
      if (!isFaceUv(cube.uv)) {
        const [width, height] = boxUvSpan(cube.size)
        if (!width || !height) continue
        const start = cube.uv
        add({ x: start[0], y: start[1], width, height }, at => {
          promoteCubeField(cube, 'uv')
          cube.uv = [...at]
        })
        continue
      }
      const rects = cubeUvRects(cube, bone)
      for (const face of FACE_NAMES) {
        const rect = rects[face]
        const entry = cube.uv[face]
        if (entry && hasRawUv(entry)) return null
        if (!rect || !entry) continue
        const region = faceUvRegion(rect, face as FaceName)
        if (!region.width || !region.height) continue
        add({ x: region.x, y: region.y, width: region.width, height: region.height }, at => {
          promoteFaceField(entry, 'uv')
          promoteFaceField(entry, 'uv_size')
          // The region moves; the face keeps its flips and size.
          entry.uv = [rect.uv[0] + at[0] - region.x, rect.uv[1] + at[1] - region.y]
          entry.uv_size = [...rect.size]
        })
      }
    }

  // Shelves, tallest pieces first: simple, and tight for the boxy pieces models are made of.
  const order = [...islands].sort(
    (a, b) => b.rect.height - a.rect.height || b.rect.width - a.rect.width
  )
  const widthOf = (island: Island) => Math.ceil(island.rect.width)
  const heightOf = (island: Island) => Math.ceil(island.rect.height)
  const area = order.reduce(
    (sum, island) => sum + (widthOf(island) + padding) * (heightOf(island) + padding),
    0
  )
  const widest = order.reduce((max, island) => Math.max(max, widthOf(island)), 0) + padding * 2
  let textureWidth = options.textureWidth ?? Math.max(16, widest, Math.ceil(Math.sqrt(area)))
  if (options.powerOfTwo && !options.textureWidth) textureWidth = nextPowerOfTwo(textureWidth)

  const moves: UvMove[] = []
  let cursor: Vec2 = [padding, padding]
  let shelf = 0
  for (const island of order) {
    if (cursor[0] + widthOf(island) + padding > textureWidth && cursor[0] > padding) {
      cursor = [padding, cursor[1] + shelf + padding]
      shelf = 0
    }
    const at: Vec2 = [cursor[0], cursor[1]]
    for (const place of island.places) place(at)
    moves.push({ from: island.rect, to: at })
    cursor = [cursor[0] + widthOf(island) + padding, cursor[1]]
    shelf = Math.max(shelf, heightOf(island))
  }
  let textureHeight = Math.max(16, cursor[1] + shelf + padding)
  if (options.powerOfTwo) textureHeight = nextPowerOfTwo(textureHeight)

  promoteGeometryDescriptionField(geometry, 'texture_width')
  promoteGeometryDescriptionField(geometry, 'texture_height')
  geometry.description.texture_width = textureWidth
  geometry.description.texture_height = textureHeight
  return { geometry, textureWidth, textureHeight, moves }
}

/**
 * Scale every UV of a geometry by `factor` (new size over old), as when its
 * texture grows from 32×32 to 64×64 with the same picture. A box-UV unwrap
 * keeps its size (it follows the cube), so only its origin moves.
 */
export function scaleGeometryUvs(geometry: EditableGeometry, factor: Vec2) {
  for (const bone of geometry.bones)
    for (const cube of bone.cubes) {
      if (cube.rawValue !== undefined || cube.rawFields?.uv !== undefined) continue
      if (!isFaceUv(cube.uv)) {
        promoteCubeField(cube, 'uv')
        cube.uv = [Math.floor(cube.uv[0] * factor[0]), Math.floor(cube.uv[1] * factor[1])]
        continue
      }
      for (const face of FACE_NAMES) {
        const entry = cube.uv[face]
        if (!entry || hasRawUv(entry)) continue
        if (entry.uv) {
          promoteFaceField(entry, 'uv')
          entry.uv = [entry.uv[0] * factor[0], entry.uv[1] * factor[1]]
        }
        // A face without uv_size covers its cube face; it scales all the same.
        const size = entry.uv_size ?? faceUvSize(cube.size, face)
        promoteFaceField(entry, 'uv_size')
        entry.uv_size = [size[0] * factor[0], size[1] * factor[1]]
      }
    }
}

/**
 * Copy texels into a new texture of `size` (in texels) as `moves` say; the
 * rest is transparent. `scale` is pixels per texel (2 for a 2× texture).
 */
export function moveUvPixels(
  source: UvPixels,
  moves: readonly UvMove[],
  size: { width: number; height: number },
  scale = 1
): UvPixels {
  const width = Math.round(size.width * scale)
  const height = Math.round(size.height * scale)
  const data = new Uint8ClampedArray(width * height * 4)
  for (const { from, to } of moves) {
    const left = Math.round(from.x * scale)
    const top = Math.round(from.y * scale)
    const pixelsWide = Math.round(from.width * scale)
    const pixelsHigh = Math.round(from.height * scale)
    const toLeft = Math.round(to[0] * scale)
    const toTop = Math.round(to[1] * scale)
    for (let y = 0; y < pixelsHigh; y++) {
      const sy = top + y
      const ty = toTop + y
      if (sy < 0 || sy >= source.height || ty < 0 || ty >= height) continue
      for (let x = 0; x < pixelsWide; x++) {
        const sx = left + x
        const tx = toLeft + x
        if (sx < 0 || sx >= source.width || tx < 0 || tx >= width) continue
        const from4 = (sy * source.width + sx) * 4
        const to4 = (ty * width + tx) * 4
        data[to4] = source.data[from4]!
        data[to4 + 1] = source.data[from4 + 1]!
        data[to4 + 2] = source.data[from4 + 2]!
        data[to4 + 3] = source.data[from4 + 3]!
      }
    }
  }
  return { width, height, data }
}

/**
 * Move texels inside a texture: each rectangle's pixels go to its new place
 * and the place it left is cleared, as when a face is dragged with its paint.
 */
export function shiftUvPixels(image: UvPixels, moves: readonly UvMove[], scale = 1) {
  const copies = moves.map(move => ({
    move,
    pixels: moveUvPixels(
      image,
      [{ from: move.from, to: [0, 0] }],
      {
        width: move.from.width,
        height: move.from.height
      },
      scale
    )
  }))
  for (const { move } of copies) {
    const left = Math.round(move.from.x * scale)
    const top = Math.round(move.from.y * scale)
    for (let y = 0; y < Math.round(move.from.height * scale); y++)
      for (let x = 0; x < Math.round(move.from.width * scale); x++) {
        const px = left + x
        const py = top + y
        if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue
        image.data.fill(0, (py * image.width + px) * 4, (py * image.width + px) * 4 + 4)
      }
  }
  for (const { move, pixels } of copies) {
    const left = Math.round(move.to[0] * scale)
    const top = Math.round(move.to[1] * scale)
    for (let y = 0; y < pixels.height; y++)
      for (let x = 0; x < pixels.width; x++) {
        const px = left + x
        const py = top + y
        if (px < 0 || py < 0 || px >= image.width || py >= image.height) continue
        const from4 = (y * pixels.width + x) * 4
        // Transparent texels of the piece do not erase what is under its new place.
        if (!pixels.data[from4 + 3]) continue
        image.data.set(pixels.data.subarray(from4, from4 + 4), (py * image.width + px) * 4)
      }
  }
}

/** Face colours of a painted template, after the axis each face looks along. */
const TEMPLATE_COLORS: Record<FaceName, [number, number, number]> = {
  north: [58, 115, 222],
  south: [46, 170, 220],
  east: [222, 64, 64],
  west: [230, 128, 60],
  up: [72, 190, 92],
  down: [150, 200, 70]
}

/**
 * A template texture for a geometry's UVs: each face filled with a colour for
 * its side and outlined darker, so painting starts from a readable map.
 */
export function paintUvTemplate(
  geometry: EditableGeometry,
  size: { width: number; height: number },
  scale = 1
): UvPixels {
  const width = Math.round(size.width * scale)
  const height = Math.round(size.height * scale)
  const data = new Uint8ClampedArray(width * height * 4)
  for (const bone of geometry.bones)
    for (const cube of bone.cubes) {
      const rects = cubeUvRects(cube, bone)
      for (const face of FACE_NAMES) {
        const rect = rects[face]
        if (!rect) continue
        const region = faceUvRegion(rect, face)
        const left = Math.round(region.x * scale)
        const top = Math.round(region.y * scale)
        const right = Math.round((region.x + region.width) * scale)
        const bottom = Math.round((region.y + region.height) * scale)
        const [r, g, b] = TEMPLATE_COLORS[face]
        for (let y = Math.max(0, top); y < Math.min(height, bottom); y++)
          for (let x = Math.max(0, left); x < Math.min(width, right); x++) {
            const edge = x === left || y === top || x === right - 1 || y === bottom - 1
            const shade = edge ? 0.7 : 1
            const at = (y * width + x) * 4
            data[at] = r * shade
            data[at + 1] = g * shade
            data[at + 2] = b * shade
            data[at + 3] = 255
          }
      }
    }
  return { width, height, data }
}
