import { beforeAll, describe, expect, it, vi } from 'vitest'
import type { WorldBlockLibrary } from '@salplabs/ide-runtime/protocol'
import { prepareBlockModelIcon } from './blockModelIcons'
import { resolveBlockModel } from './blockModels'
import { createBlockTextureStore, type BlockTextureStore } from './blockTextures'
import type { Face, StudioBlock } from './studioTypes'
import { loadVanillaModelFixture } from '~/features/shared/vanillaModelFixture'

beforeAll(loadVanillaModelFixture)

/**
 * The library the Rust resolver builds from Mojang's 1.26.60 `blocks.json`
 * and `terrain_texture.json` (see `world_blocks.rs` tests), including the
 * data-driven `black_concrete_slab` whose behavior file keeps these textures.
 */
function vanillaBlock(name: string, faceTextures: Record<string, string>) {
  return {
    identifier: `minecraft:${name}`,
    texture: faceTextures['*'] ?? faceTextures.side ?? null,
    faceTextures,
    source: 'vanilla' as const,
    supported: true
  }
}

const STONE_SLAB_TOP = [
  'stone_slab_top',
  'sandstone_top',
  'planks_oak',
  'cobblestone',
  'brick',
  'stonebrick',
  'quartz_block_top',
  'nether_brick'
].map(name => `textures/blocks/${name}`)
const COBBLESTONE_WALL = [
  'cobblestone',
  'cobblestone_mossy',
  'stone_granite',
  'stone_diorite',
  'stone_andesite',
  'sandstone_normal',
  'brick'
].map(name => `textures/blocks/${name}`)

type ShapeBox = [number, number, number, number, number, number]
const SLAB: ShapeBox = [0, 0, 0, 16, 8, 16]
const WALL: ShapeBox[] = [
  [4, 0, 4, 12, 16, 12],
  [5, 0, 0, 11, 14, 4],
  [5, 0, 12, 11, 14, 16]
]

const library: WorldBlockLibrary = {
  blocks: Object.fromEntries(
    [
      vanillaBlock('oak_stairs', { '*': 'wood_oak' }),
      vanillaBlock('stone_slab', {
        down: 'stone_slab_bottom',
        side: 'stone_slab_side',
        up: 'stone_slab_top'
      }),
      vanillaBlock('cobblestone_wall', { '*': 'cobblestone_wall' }),
      vanillaBlock('stone_brick_slab', { '*': 'stone_brick_slab' }),
      vanillaBlock('andesite_wall', { '*': 'andesite_wall' }),
      vanillaBlock('black_concrete_slab', { '*': 'black_concrete' }),
      vanillaBlock('oak_fence', { '*': 'wood_oak' }),
      vanillaBlock('glass_pane', { '*': 'glass_pane_top' }),
      vanillaBlock('white_carpet', { '*': 'wool_white' }),
      vanillaBlock('enchanting_table', { '*': 'enchanting_table_side' })
    ].map(definition => [definition.identifier, definition])
  ),
  // Inventory forms as `salp_bedrock_formats::inventory_shape` serves them
  // (pinned by `inventory_forms_come_from_the_placed_shapes`).
  inventoryShapes: Object.fromEntries(
    Object.entries({
      oak_stairs: [
        [0, 0, 0, 16, 8, 16],
        [8, 8, 0, 16, 16, 16]
      ],
      stone_slab: [SLAB],
      stone_brick_slab: [SLAB],
      black_concrete_slab: [SLAB],
      cobblestone_wall: WALL,
      andesite_wall: WALL,
      oak_fence: [
        [6, 0, 0, 10, 16, 4],
        [6, 0, 12, 10, 16, 16],
        [7, 6, 0, 9, 9, 16],
        [7, 12, 0, 9, 15, 16]
      ],
      glass_pane: [
        [7, 0, 7, 9, 16, 9],
        [9, 0, 7, 16, 16, 9],
        [0, 0, 7, 7, 16, 9]
      ],
      white_carpet: [[0, 0, 0, 16, 1, 16]],
      enchanting_table: [[0, 0, 0, 16, 12, 16]]
    } satisfies Record<string, ShapeBox[]>).map(([name, boxes]) => [`minecraft:${name}`, boxes])
  ),
  textures: {
    wood_oak: 'textures/blocks/planks_oak',
    stone_slab_top: 'textures/blocks/stone_slab_top',
    stone_slab_bottom: 'textures/blocks/stone_slab_top',
    stone_slab_side: 'textures/blocks/stone_slab_side',
    cobblestone_wall: 'textures/blocks/cobblestone',
    stone_brick_slab: 'textures/blocks/stonebrick',
    andesite_wall: 'textures/blocks/stone_andesite',
    black_concrete: 'textures/blocks/concrete_black',
    glass_pane_top: 'textures/blocks/glass_pane_top',
    wool_white: 'textures/blocks/wool_colored_white',
    enchanting_table_side: 'textures/blocks/enchanting_table_side'
  },
  textureVariants: {
    stone_slab_top: STONE_SLAB_TOP,
    stone_slab_bottom: STONE_SLAB_TOP,
    stone_slab_side: STONE_SLAB_TOP.map(path =>
      path.replace('stone_slab_top', 'stone_slab_side').replace('_top', '_side')
    ),
    cobblestone_wall: COBBLESTONE_WALL
  },
  variantStates: {
    stone_slab_type: [
      'smooth_stone',
      'sandstone',
      'wood',
      'cobblestone',
      'brick',
      'stone_brick',
      'quartz',
      'nether_brick'
    ],
    wall_block_type: ['cobblestone', 'mossy_cobblestone', 'granite', 'diorite', 'andesite']
  },
  diagnostics: []
}

function block(name: string, states: Record<string, unknown> = {}): StudioBlock {
  return { name: `minecraft:${name}`, states, version: 0 }
}

/** The inventory icon's baked mesh and the texture each material asks for. */
async function icon(name: string, states: Record<string, unknown> = {}) {
  const definition = resolveBlockModel(block(name, states), library, true)
  expect(definition, name).not.toBeNull()
  const loadModel = vi.fn(async (_texture: string) => null)
  const prepared = await prepareBlockModelIcon(
    { loadModel } as unknown as BlockTextureStore,
    block(name, states),
    definition!
  )
  return { ...prepared, requested: loadModel.mock.calls.map(([texture]) => texture) }
}

type Baked = Awaited<ReturnType<typeof icon>>['buffers']

/** Bounds of the baked mesh in block sixteenths. */
function bounds(buffers: Baked) {
  const min = [Infinity, Infinity, Infinity]
  const max = [-Infinity, -Infinity, -Infinity]
  for (let index = 0; index < buffers.positions.length; index += 3)
    for (let axis = 0; axis < 3; axis++) {
      min[axis] = Math.min(min[axis]!, buffers.positions[index + axis]!)
      max[axis] = Math.max(max[axis]!, buffers.positions[index + axis]!)
    }
  return { min, max }
}

/**
 * Orthographic silhouette along one axis on a 16×16 pixel grid, row 0 at
 * the top: a pixel is set when a triangle covers its center.
 */
function silhouette(buffers: Baked, along: 0 | 2): string[] {
  const u = along === 0 ? 2 : 0
  const grid = Array.from({ length: 16 }, () => Array<string>(16).fill('.'))
  const { positions, indices } = buffers
  for (let triangle = 0; triangle < indices.length; triangle += 3) {
    const points = [0, 1, 2].map(corner => {
      const vertex = indices[triangle + corner]! * 3
      return [positions[vertex + u]!, positions[vertex + 1]!] as const
    })
    const [a, b, c] = points as [
      readonly [number, number],
      readonly [number, number],
      readonly [number, number]
    ]
    const area = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
    if (!area) continue
    for (let y = 0; y < 16; y++)
      for (let x = 0; x < 16; x++) {
        const p = [x + 0.5, y + 0.5]
        const w0 = ((b[0] - p[0]!) * (c[1] - p[1]!) - (b[1] - p[1]!) * (c[0] - p[0]!)) / area
        const w1 = ((c[0] - p[0]!) * (a[1] - p[1]!) - (c[1] - p[1]!) * (a[0] - p[0]!)) / area
        if (w0 >= 0 && w1 >= 0 && 1 - w0 - w1 >= 0) grid[15 - y]![x] = '#'
      }
  }
  return grid.map(row => row.join(''))
}

describe('vanilla stairs, slabs and walls', () => {
  it('draws oak stairs as a full-width step with planks on every face', async () => {
    const { buffers, requested } = await icon('oak_stairs')
    expect(bounds(buffers)).toEqual({ min: [0, 0, 0], max: [16, 16, 16] })
    expect(new Set(requested)).toEqual(new Set(['textures/blocks/planks_oak']))
    // Seen from the side the stair profile is an L: a full bottom half and
    // one raised half.
    const side = silhouette(buffers, 2)
    expect(side.slice(8)).toEqual(Array(8).fill('#'.repeat(16)))
    for (const row of side.slice(0, 8)) expect(row.replaceAll('.', '')).toHaveLength(8)
    expect(new Set(side.slice(0, 8)).size).toBe(1)
    // From the front it covers the whole block.
    expect(silhouette(buffers, 0)).toEqual(Array(16).fill('#'.repeat(16)))
  })

  it('draws a slab as the bottom half with its variant texture', async () => {
    const plain = await icon('stone_slab')
    expect(bounds(plain.buffers)).toEqual({ min: [0, 0, 0], max: [16, 8, 16] })
    expect(new Set(plain.requested)).toEqual(
      new Set(['textures/blocks/stone_slab_top', 'textures/blocks/stone_slab_side'])
    )
    const brick = await icon('stone_slab', { stone_slab_type: 'brick' })
    expect(new Set(brick.requested)).toEqual(new Set(['textures/blocks/brick']))
    expect(silhouette(brick.buffers, 0)).toEqual([
      ...Array(8).fill('.'.repeat(16)),
      ...Array(8).fill('#'.repeat(16))
    ])
  })

  it('draws a wall as a post with connections to both sides', async () => {
    const { buffers, requested } = await icon('cobblestone_wall')
    expect(bounds(buffers)).toEqual({ min: [4, 0, 0], max: [12, 16, 16] })
    expect(new Set(requested)).toEqual(new Set(['textures/blocks/cobblestone']))
    // Across the connections: the placed wall's arms span the block below
    // the post's top.
    const across = silhouette(buffers, 0)
    expect(across.slice(0, 2)).toEqual(Array(2).fill('....########....'))
    expect(across.slice(2)).toEqual(Array(14).fill('#'.repeat(16)))
    const andesite = await icon('cobblestone_wall', { wall_block_type: 'andesite' })
    expect(new Set(andesite.requested)).toEqual(new Set(['textures/blocks/stone_andesite']))
  })

  it('draws flattened and data-driven identifiers with their own textures', async () => {
    for (const [name, texture, height] of [
      ['stone_brick_slab', 'textures/blocks/stonebrick', 8],
      ['black_concrete_slab', 'textures/blocks/concrete_black', 8],
      ['andesite_wall', 'textures/blocks/stone_andesite', 16]
    ] as const) {
      const { buffers, requested } = await icon(name)
      expect(bounds(buffers).max[1], name).toBe(height)
      expect(new Set(requested), name).toEqual(new Set([texture]))
    }
  })

  it('draws a fence as two posts joined by bars', async () => {
    const { buffers, requested } = await icon('oak_fence')
    expect(bounds(buffers)).toEqual({ min: [6, 0, 0], max: [10, 16, 16] })
    expect(new Set(requested)).toEqual(new Set(['textures/blocks/planks_oak']))
    expect(silhouette(buffers, 0)).toEqual([
      '#'.repeat(4) + '.'.repeat(8) + '#'.repeat(4),
      ...Array(3).fill('#'.repeat(16)),
      ...Array(3).fill('#'.repeat(4) + '.'.repeat(8) + '#'.repeat(4)),
      ...Array(3).fill('#'.repeat(16)),
      ...Array(6).fill('#'.repeat(4) + '.'.repeat(8) + '#'.repeat(4))
    ])
  })

  it('draws a pane across the camera and a carpet on the floor', async () => {
    const pane = await icon('glass_pane')
    expect(bounds(pane.buffers)).toEqual({ min: [0, 0, 7], max: [16, 16, 9] })
    expect(new Set(pane.requested)).toEqual(new Set(['textures/blocks/glass_pane_top']))
    const carpet = await icon('white_carpet')
    expect(bounds(carpet.buffers)).toEqual({ min: [0, 0, 0], max: [16, 1, 16] })
  })

  it('projects box textures from the block position like the native mesher', async () => {
    const { buffers } = await icon('oak_stairs')
    const { positions, normals, uvs } = buffers
    for (let vertex = 0; vertex < positions.length / 3; vertex++) {
      const vector = (values: ArrayLike<number>, round = false) =>
        [0, 1, 2].map(axis => {
          const value = values[vertex * 3 + axis]!
          return round ? Math.round(value) : value
        }) as [number, number, number]
      const [x, y, z] = vector(positions)
      const [nx, ny, nz] = vector(normals, true)
      // `project_uv` in `voxel_mesh.rs`: U follows the viewer's right, V +Y
      // on sides; tops run U along +X and V along -Z.
      const expected =
        nx < 0
          ? [z, y]
          : nx > 0
            ? [16 - z, y]
            : nz < 0
              ? [16 - x, y]
              : nz > 0
                ? [x, y]
                : ny > 0
                  ? [x, 16 - z]
                  : [x, z]
      expect([uvs[vertex * 2], uvs[vertex * 2 + 1]], `${x},${y},${z} ${nx},${ny},${nz}`).toEqual(
        expected
      )
    }
  })

  it('keeps vanilla models over shape boxes', () => {
    const table = resolveBlockModel(block('enchanting_table'), library, true)
    expect(table?.geometry.description?.identifier).not.toBe('geometry.salp.block_shape')
    // Placed box shapes keep the native mesher.
    expect(resolveBlockModel(block('oak_stairs'), library)).toBeNull()
  })

  it('textures placed top and double slabs by their variant state', () => {
    const store = createBlockTextureStore({
      context: () => null,
      library: () => library,
      libraryReady: () => null
    })
    const faces: Face[] = ['up', 'down', 'north']
    const top = block('stone_slab', { stone_slab_type: 'quartz', top_slot_bit: true })
    expect(faces.map(face => store.texturePath(top, face))).toEqual([
      'textures/blocks/quartz_block_top',
      'textures/blocks/quartz_block_top',
      'textures/blocks/quartz_block_side'
    ])
    // Placed slabs keep the native mesher's half block, which follows the
    // block's vertical half; only inventory items use the model.
    expect(resolveBlockModel(top, library)).toBeNull()
    const wall = block('cobblestone_wall', { 'minecraft:wall_block_type': 'granite' })
    expect(store.texturePath(wall, 'east')).toBe('textures/blocks/stone_granite')
    expect(store.texturePath(block('cobblestone_wall'), 'east')).toBe('textures/blocks/cobblestone')
    store.dispose()
  })
})
