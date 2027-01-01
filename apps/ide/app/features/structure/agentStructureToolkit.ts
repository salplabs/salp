import {
  applyMcstructureEdits,
  createMcstructure,
  openMcstructureSession
} from '@salplabs/ide-runtime/browser'
import { DEFAULT_BLOCK_VERSION } from '~/workbench/creation/blockVersion'
import { loadWorldBlockLibrary } from '~/features/shared/worldBlocks'
import { applyStructureOperations, parseBlockSpec } from './agentStructureOps'
import { renderStructureViews } from './agentStructureRender'
import type {
  StructureGrid,
  StructureSize,
  StructureToolkit
} from '~/workbench/agent/tools/structureToolkit'

/** 64 × 256 × 64; one bounded block read in the Rust engine. */
const MAX_BLOCKS = 1_048_576
const FACING = ['down', 'up', 'north', 'south', 'west', 'east']

/** The runtime may transfer (detach) the buffer it is given, so every call gets its own copy. */
const copy = (bytes: Uint8Array) => new Uint8Array(bytes)

async function withSession<T>(
  bytes: Uint8Array,
  use: (session: Awaited<ReturnType<typeof openMcstructureSession>>) => Promise<T>
): Promise<T> {
  const session = await openMcstructureSession(copy(bytes))
  try {
    return await use(session)
  } finally {
    await session.close().catch(() => undefined)
  }
}

export const structureAgentToolkit: StructureToolkit = {
  id: 'structure',
  maxBlocks: MAX_BLOCKS,
  create(size, fill) {
    return createMcstructure({
      size: { x: size[0], y: size[1], z: size[2] },
      initialBlock: fill ?? { name: 'minecraft:air', states: {}, version: DEFAULT_BLOCK_VERSION }
    })
  },
  read(bytes) {
    return withSession(bytes, async session => {
      const preview = await session.preview()
      const size: StructureSize = [preview.size.x, preview.size.y, preview.size.z]
      if (size[0] * size[1] * size[2] > MAX_BLOCKS)
        throw new Error(
          `This structure has ${(size[0] * size[1] * size[2]).toLocaleString()} blocks; the agent tools read at most ${MAX_BLOCKS.toLocaleString()}.`
        )
      const indices = preview.primaryBlockIndices
      if (!indices || indices.length !== size[0] * size[1] * size[2])
        throw new Error('This runtime cannot read raw structure blocks.')
      const palette = preview.palette.map(block => ({
        name: block.name,
        states: { ...block.states },
        version: block.version ?? DEFAULT_BLOCK_VERSION
      }))
      const grid: StructureGrid = {
        size,
        palette,
        cells: Int32Array.from(indices),
        jigsaws: [],
        entities: (preview.entities ?? []).map(entity => ({
          identifier: entity.identifier,
          position: entity.position
        }))
      }
      grid.cells.forEach((index, offset) => {
        const block = palette[index]
        if (block?.name !== 'minecraft:jigsaw') return
        const z = offset % size[2],
          y = Math.floor(offset / size[2]) % size[1],
          x = Math.floor(offset / (size[2] * size[1]))
        grid.jigsaws.push({
          at: [x, y, z],
          facing: FACING[Number(block.states.facing_direction ?? 0)] ?? 'down'
        })
      })
      return grid
    })
  },
  resize(bytes, size) {
    return withSession(bytes, async session => {
      await session.resize({ x: size[0], y: size[1], z: size[2] })
      return session.write()
    })
  },
  async write(bytes, edits) {
    let current: Uint8Array = bytes
    // Keep each request inside the engine's per-call edit budget.
    for (let start = 0; start < edits.length; start += 65_536)
      current = await applyMcstructureEdits(copy(current), edits.slice(start, start + 65_536))
    return current
  },
  async knownBlocks(project) {
    try {
      const { library } = await loadWorldBlockLibrary(
        project.requestWorldBlocks
          ? { requestWorldBlocks: () => project.requestWorldBlocks!() }
          : {}
      )
      const names = Object.keys(library.blocks)
      return names.length ? new Set(names) : null
    } catch {
      return null
    }
  },
  parseBlock: parseBlockSpec,
  applyOperations: applyStructureOperations,
  render: renderStructureViews
}
