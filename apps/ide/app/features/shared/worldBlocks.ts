import type {
  McStructureBlock,
  WorldBlockDefinition,
  WorldBlockLibrary,
  VanillaVersion
} from '@salplabs/ide-runtime/protocol'
import { requestWorldBlocks, vanillaQueries, type WorldBlocks } from '@salplabs/ide-runtime/browser'
import { previewRelease } from '~/workbench/preview/layeredFiles'
import { textureFrame } from '@salplabs/pyrosome/blockUv'

export { DEFAULT_BLOCK_VERSION } from '~/workbench/creation/blockVersion'
export type { WorldBlocks } from '@salplabs/ide-runtime/browser'

/** Where structure and world voxel previews get their block library. */
type WorldBlockContext = {
  vanillaVersion?: VanillaVersion
  /**
   * The project index's library, layered buffer → project → vanilla
   * (`Layers::world_blocks`). Without it, the release's library alone.
   */
  requestWorldBlocks?: () => Promise<WorldBlocks>
}

const NO_WORLD_BLOCKS: WorldBlocks = {
  library: { blocks: {}, textures: {}, diagnostics: [] },
  files: { blocks: {}, terrain: {}, geometries: {} }
}

/**
 * The one resolved world block library: from the project index when the
 * context has one, else from the selected release's index, else empty (no
 * release installed or offline), so previews still render placeholders.
 * Never resolved or merged here.
 */
export async function loadWorldBlockLibrary(
  context: WorldBlockContext | null | undefined
): Promise<WorldBlocks> {
  if (context?.requestWorldBlocks) return context.requestWorldBlocks()
  try {
    const release = context?.vanillaVersion ?? (await previewRelease())
    return release ? await requestWorldBlocks(vanillaQueries, release) : NO_WORLD_BLOCKS
  } catch {
    return NO_WORLD_BLOCKS
  }
}

function directionMaterialKey(direction: string): string[] {
  const aliases: Record<string, string[]> = {
    west: ['west', 'side', '*', 'default'],
    east: ['east', 'side', '*', 'default'],
    down: ['down', 'bottom', '*', 'default'],
    up: ['up', 'top', '*', 'default'],
    north: ['north', 'side', '*', 'default'],
    south: ['south', 'side', '*', 'default']
  }
  return aliases[direction] ?? ['*', 'default', 'side']
}

type BlockFaceDirection = 'west' | 'east' | 'down' | 'up' | 'north' | 'south'

function blockState(states: Record<string, unknown>, ...keys: string[]): unknown {
  for (const key of keys) {
    if (Object.hasOwn(states, key)) return states[key]
  }
  return undefined
}

type Vec3 = readonly [number, number, number]

const FACES: readonly BlockFaceDirection[] = ['west', 'east', 'down', 'up', 'north', 'south']

const FACE_VECTORS: Record<BlockFaceDirection, Vec3> = {
  west: [-1, 0, 0],
  east: [1, 0, 0],
  down: [0, -1, 0],
  up: [0, 1, 0],
  north: [0, 0, -1],
  south: [0, 0, 1]
}

/**
 * Where the top and right edge of a texture point on each face, from the one
 * UV projection (`blockUv`, Rust's `project_uv`). Every frame has
 * right × up = outward normal, so orienting a block only ever turns a face
 * texture, never mirrors it.
 */
const TEXTURE_UP = Object.fromEntries(FACES.map(face => [face, textureFrame(face).up])) as Record<
  BlockFaceDirection,
  BlockFaceDirection
>
const TEXTURE_RIGHT = Object.fromEntries(
  FACES.map(face => [face, textureFrame(face).right])
) as Record<BlockFaceDirection, BlockFaceDirection>

/** Bedrock `direction`/`rotation` order: 0 south, 1 west, 2 north, 3 east. */
const ROTATION_DIRECTIONS = ['south', 'west', 'north', 'east'] as const

const OPPOSITE: Record<BlockFaceDirection, BlockFaceDirection> = {
  west: 'east',
  east: 'west',
  down: 'up',
  up: 'down',
  north: 'south',
  south: 'north'
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]]
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

function faceOf(vector: Vec3): BlockFaceDirection {
  return FACES.find(face => dot(FACE_VECTORS[face], vector) > 0.5)!
}

/**
 * A rigid block rotation, given by where the definition's front and top
 * faces end up in the world.
 */
type BlockOrientation = {
  front: BlockFaceDirection
  top: BlockFaceDirection
  worldFront: BlockFaceDirection
  worldTop: BlockFaceDirection
}

/** Map a face through the orientation (`inverse`: world back to definition). */
function orientFace(
  orientation: BlockOrientation,
  face: BlockFaceDirection,
  inverse = false
): BlockFaceDirection {
  const from = inverse
    ? [orientation.worldFront, orientation.worldTop]
    : [orientation.front, orientation.top]
  const to = inverse
    ? [orientation.front, orientation.top]
    : [orientation.worldFront, orientation.worldTop]
  const [f, u] = from.map(direction => FACE_VECTORS[direction!]) as [Vec3, Vec3]
  const [g, w] = to.map(direction => FACE_VECTORS[direction!]) as [Vec3, Vec3]
  const v = FACE_VECTORS[face]
  const side = cross(f, u)
  const worldSide = cross(g, w)
  const [a, b, c] = [dot(v, f), dot(v, u), dot(v, side)]
  return faceOf([
    g[0] * a + w[0] * b + worldSide[0] * c,
    g[1] * a + w[1] * b + worldSide[1] * c,
    g[2] * a + w[2] * b + worldSide[2] * c
  ])
}

type BlockFaceOptions = {
  /**
   * The face the definition draws its front texture on: most directional
   * blocks use south, jigsaw blocks use north.
   */
  front?: 'north' | 'south'
  /**
   * Jigsaw blocks facing up or down point their top (the lock texture) along
   * their `rotation` state instead of a fixed side.
   */
  topFromRotation?: boolean
  /**
   * Where the top of a face texture points on the unrotated block, for faces
   * the game draws turned (jigsaw side arrows point at the front). Faces not
   * listed keep the mesher's frame.
   */
  textureTops?: Partial<Record<BlockFaceDirection, BlockFaceDirection>>
}

const IDENTITY: BlockOrientation = {
  front: 'north',
  top: 'up',
  worldFront: 'north',
  worldTop: 'up'
}

function blockOrientation(
  block: Pick<McStructureBlock, 'states'> | undefined,
  options: BlockFaceOptions
): BlockOrientation | null {
  if (!block) return null
  const front = options.front ?? 'south'
  const axis = blockState(
    block.states,
    'minecraft:pillar_axis',
    'pillar_axis',
    'minecraft:axis',
    'axis'
  )
  // Pillars tip their end textures onto the chosen axis.
  if (axis === 'x') return { front: 'north', top: 'up', worldFront: 'north', worldTop: 'east' }
  if (axis === 'z') return { front: 'east', top: 'up', worldFront: 'east', worldTop: 'south' }

  const rawFacing = blockState(
    block.states,
    'minecraft:cardinal_direction',
    'cardinal_direction',
    'minecraft:facing_direction',
    'facing_direction'
  )
  if (rawFacing === 0 || rawFacing === 1) {
    const worldFront = rawFacing === 1 ? 'up' : 'down'
    const rotation = blockState(block.states, 'rotation')
    if (options.topFromRotation && typeof rotation === 'number') {
      return {
        front,
        top: 'up',
        worldFront,
        worldTop: ROTATION_DIRECTIONS[((Math.trunc(rotation) % 4) + 4) % 4]!
      }
    }
    // The front tips forward onto the vertical face, the top falls back.
    return { front, top: 'up', worldFront, worldTop: rawFacing === 1 ? OPPOSITE[front] : front }
  }
  let facing: 'north' | 'east' | 'south' | 'west' | undefined
  if (typeof rawFacing === 'string') {
    const normalized = rawFacing.toLowerCase()
    if (
      normalized === 'north' ||
      normalized === 'east' ||
      normalized === 'south' ||
      normalized === 'west'
    ) {
      facing = normalized
    }
  } else if (typeof rawFacing === 'number') {
    facing = ({ 2: 'north', 3: 'south', 4: 'west', 5: 'east' } as Record<number, typeof facing>)[
      rawFacing
    ]
  }
  return facing ? { front, top: 'up', worldFront: facing, worldTop: 'up' } : null
}

/** Quarter turns clockwise, 0-3. */
export type TextureTurn = 0 | 1 | 2 | 3

type BlockFaceTexture = {
  /** Face of the definition (blocks.json) whose texture this world face shows. */
  direction: string
  /** How far to turn that texture clockwise so it follows the block's rotation. */
  turn: TextureTurn
}

/**
 * The definition face and texture turn for one world-space face of a block,
 * treating facing states as a rigid rotation of the whole block like the game
 * does: arrows and fronts on rotated blocks point where the block points.
 */
export function blockFaceTexture(
  block: Pick<McStructureBlock, 'states'> | undefined,
  direction: string,
  options: BlockFaceOptions = {}
): BlockFaceTexture {
  if (!FACES.includes(direction as BlockFaceDirection)) return { direction, turn: 0 }
  const face = direction as BlockFaceDirection
  const orientation = blockOrientation(block, options) ?? IDENTITY
  const source = orientFace(orientation, face, true)
  // Where the source texture's top lands in the world, against this face's frame.
  const top = orientFace(orientation, options.textureTops?.[source] ?? TEXTURE_UP[source])
  const turn: TextureTurn =
    top === TEXTURE_UP[face]
      ? 0
      : top === TEXTURE_RIGHT[face]
        ? 1
        : top === OPPOSITE[TEXTURE_UP[face]]
          ? 2
          : 3
  return { direction: source, turn }
}

/** How a definition orients its faces; jigsaw blocks put their front on north. */
function blockFaceOptions(definition: WorldBlockDefinition): BlockFaceOptions {
  const front =
    /front/i.test(definition.faceTextures?.north ?? '') &&
    !/front/i.test(definition.faceTextures?.south ?? '')
      ? 'north'
      : 'south'
  if (!/(?:^|:)jigsaw$/.test(definition.identifier)) return { front }
  // Jigsaw side arrows point out of the front, the way the connector faces.
  return { front, topFromRotation: true, textureTops: { east: front, west: front, down: front } }
}

/** Texture alias and turn for one world face of a block. */
export function faceTextureFor(
  definition: WorldBlockDefinition | undefined,
  direction: string,
  block?: Pick<McStructureBlock, 'states'>
): { alias: string; turn: TextureTurn } | null {
  if (!definition) return null
  const face = blockFaceTexture(block, direction, blockFaceOptions(definition))
  for (const key of directionMaterialKey(face.direction)) {
    const value = definition.faceTextures?.[key]
    if (value) return { alias: value, turn: face.turn }
  }
  return definition.texture ? { alias: definition.texture, turn: face.turn } : null
}

/**
 * Index into a terrain alias's variant list from the block's legacy variant
 * state (`stone_slab_type`, `wall_block_type`), or null when it has none.
 */
function variantIndex(
  library: WorldBlockLibrary,
  block: Pick<McStructureBlock, 'states'> | undefined
): number | null {
  const orders = library.variantStates
  if (!orders || !block?.states) return null
  for (const [key, value] of Object.entries(block.states)) {
    const order = orders[key.replace(/^minecraft:/, '')]
    if (!order) continue
    const index = order.indexOf(String(value).replace(/^light_gray$/, 'silver'))
    if (index >= 0) return index
  }
  return null
}

/**
 * Texture path of a terrain alias. Aliases that list one texture per legacy
 * variant (`stone_slab_top`) pick the block's variant, else the first.
 */
export function texturePathFor(
  library: WorldBlockLibrary,
  alias: string,
  block?: Pick<McStructureBlock, 'states'>
): string | null {
  const key = alias.replace(/^textures\//, '')
  const variants = library.textureVariants?.[key] ?? library.textureVariants?.[alias]
  if (variants) {
    const index = variantIndex(library, block)
    const variant = index === null ? undefined : variants[index]
    if (variant) return variant
  }
  return library.textures[key] ?? library.textures[alias] ?? (alias.includes('/') ? alias : null)
}
