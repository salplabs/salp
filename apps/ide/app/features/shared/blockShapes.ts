import { boxUvFaceRects, type BedrockGeometry, type Vec3 } from '@salplabs/model-viewer/core'
import { boxFaceUv } from '@salplabs/pyrosome/blockUv'

/** A shape with the textures of a block, as Bedrock geometry. */
export type BlockShapeModel = { geometry: BedrockGeometry; textures: Record<string, string> }

type FaceName = 'north' | 'east' | 'south' | 'west' | 'up' | 'down'
type Rect = [left: number, top: number, right: number, bottom: number]
type ShapeFace = string | Rect | { texture?: string; uv?: Rect; turn?: 90 | 180 | 270 } | null

/** One box of a shape; the format is explained in the data repository, `bedrock/studio/README.md`. */
type ShapeBox = {
  /** From west, bottom, north to east, top, south, in sixteenths of a block. */
  box: [number, number, number, number, number, number]
  texture?: string
  faces?: Partial<Record<FaceName | 'sides', ShapeFace>>
  /** The top left corner of the unfolded box in an entity texture, and its size there. */
  unfold?: [u: number, v: number, width?: number, height?: number, depth?: number]
  mirror?: boolean
  grow?: number
  /** Shows the box from the inside, such as the glow around a lit torch. */
  inside?: boolean
  rotation?: Vec3
  /** The point `rotation` turns around, instead of the middle of the box. */
  around?: Vec3
}

export type BlockShape = {
  like?: string
  boxes?: ShapeBox[]
  /** Moves the boxes of `like`; their textures move along. */
  move?: Vec3
  textures?: Record<string, string>
  textureSize?: [number, number]
}

const SIDES: readonly FaceName[] = ['north', 'east', 'south', 'west']
const FACES: readonly FaceName[] = [...SIDES, 'up', 'down']
/** The axis a face looks along. */
const AXIS = { north: 2, south: 2, east: 0, west: 0, up: 1, down: 1 } as const
const OPPOSITE = {
  north: 'south',
  south: 'north',
  east: 'west',
  west: 'east',
  up: 'down',
  down: 'up'
} as const

function boxCube({ box, faces, rotation, around, ...rest }: ShapeBox): {
  origin: Vec3
  size: Vec3
  uv: Record<string, object>
  inflate?: number
  rotation?: Vec3
  pivot?: Vec3
} {
  const [x0, y0, z0, x1, y1, z1] = box
  const size: Vec3 = [x1 - x0, y1 - y0, z1 - z0]
  const flat = size.indexOf(0)
  const unfolded =
    rest.unfold &&
    boxUvFaceRects(
      [rest.unfold[0], rest.unfold[1]],
      rest.unfold.length > 2 ? (rest.unfold.slice(2) as Vec3) : size,
      rest.mirror
    )
  const uv: Record<string, object> = {}
  for (const face of FACES) {
    // A flat box is a plane: its edges have no area.
    if (flat >= 0 && AXIS[face] !== flat) continue
    const own =
      faces?.[face] !== undefined ? faces[face] : AXIS[face] === 1 ? undefined : faces?.sides
    if (own === null) continue
    const {
      texture = rest.texture ?? '*',
      uv: rect,
      turn
    } = typeof own === 'string' ? { texture: own } : Array.isArray(own) ? { uv: own } : (own ?? {})
    // The geometry format reads top and bottom faces from the far corner.
    const placed = rect
      ? AXIS[face] === 1
        ? { uv: [rect[2], rect[3]], uv_size: [rect[0] - rect[2], rect[1] - rect[3]] }
        : { uv: [rect[0], rect[1]], uv_size: [rect[2] - rect[0], rect[3] - rect[1]] }
      : unfolded
        ? { uv: unfolded[face].uv, uv_size: unfolded[face].size }
        : boxFaceUv(face, box)
    uv[face] = { ...placed, ...(turn ? { uv_rotation: turn } : {}), material_instance: texture }
  }
  const [px, py, pz] = around ?? [(x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2]
  return {
    // Geometry X runs opposite to block X, from the middle of the block.
    origin: [8 - x1, y0, z0 - 8],
    size,
    uv,
    ...(rest.grow ? { inflate: rest.grow } : {}),
    ...(rotation ? { rotation, pivot: [8 - px, py, pz - 8] } : {})
  }
}

type Cube = ReturnType<typeof boxCube>

/** The six walls of a box, each showing only the side that looks inwards. */
function insideOut({ inside: _, ...shown }: ShapeBox): ShapeBox[] {
  const { box, faces, around } = shown
  const middle: Vec3 = around ?? ([0, 1, 2].map(axis => (box[axis]! + box[axis + 3]!) / 2) as Vec3)
  return FACES.flatMap(face => {
    const own =
      faces?.[face] !== undefined ? faces[face] : AXIS[face] === 1 ? undefined : faces?.sides
    if (own === null) return []
    const axis = AXIS[face]
    const wall = [...box] as ShapeBox['box']
    const high = face === 'east' || face === 'up' || face === 'south'
    wall[high ? axis : axis + 3] = box[high ? axis + 3 : axis]!
    return [
      {
        ...shown,
        box: wall,
        around: middle,
        faces: { sides: null, up: null, down: null, [OPPOSITE[face]]: own ?? {} }
      }
    ]
  })
}

function moved(cubes: Cube[], move: Vec3 | undefined): Cube[] {
  if (!move) return cubes
  const shift = ([x, y, z]: Vec3): Vec3 => [x - move[0], y + move[1], z + move[2]]
  return cubes.map(cube => ({
    ...cube,
    origin: shift(cube.origin),
    ...(cube.pivot ? { pivot: shift(cube.pivot) } : {})
  }))
}

/**
 * The models of `blockModels.json`. Every entry has a geometry; `templates` also
 * has the textures of the shapes, with what they take from the one they are `like`.
 */
export function readBlockModels(source: Record<string, unknown>): {
  geometries: Record<string, BedrockGeometry>
  templates: Record<string, BlockShapeModel>
} {
  const geometries: Record<string, BedrockGeometry> = {}
  const templates: Record<string, BlockShapeModel> = {}
  const resolve = (
    name: string,
    users: readonly string[] = []
  ): Required<Omit<BlockShape, 'like' | 'move' | 'boxes'>> & { cubes: Cube[] } => {
    const shape = source[name] as BlockShape | undefined
    if (!shape || users.includes(name))
      throw new Error(
        `blockModels.json: ${users.at(-1)} is like ${name}, which ${shape ? 'is like itself' : 'does not exist'}`
      )
    const base = shape.like ? resolve(shape.like, [...users, name]) : null
    return {
      cubes: [
        ...moved(base?.cubes ?? [], shape.move),
        ...(shape.boxes ?? []).flatMap(box =>
          box.inside ? insideOut(box).map(boxCube) : boxCube(box)
        )
      ],
      textures: { ...base?.textures, ...shape.textures },
      textureSize: shape.textureSize ?? base?.textureSize ?? [16, 16]
    }
  }
  for (const [name, entry] of Object.entries(source)) {
    if ((entry as BedrockGeometry).bones) {
      geometries[name] = entry as BedrockGeometry
      continue
    }
    const { cubes, textures, textureSize } = resolve(name)
    const geometry = {
      description: {
        identifier: `geometry.salp.vanilla.${name}`,
        texture_width: textureSize[0],
        texture_height: textureSize[1]
      },
      bones: [{ name: 'root', pivot: [0, 0, 0], cubes }]
    } as BedrockGeometry
    geometries[name] = geometry
    templates[name] = { geometry, textures }
  }
  return { geometries, templates }
}
