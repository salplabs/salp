import { servicePayload } from './serviceClient'
import type {
  WorldBlockReadResult,
  WorldChunkSummary,
  WorldDimensionDescriptor,
  WorldMetadata,
  WorldRegionOccupancy,
  WorldEditSummary
} from '@salpland/protocol'
export type { WorldBlockReadResult, WorldEditSummary } from '@salpland/protocol'
import {
  MAX_WORLD_EDITS_PER_REQUEST,
  MAX_WORLD_CHUNKS_PER_REQUEST,
  type WorldBlockEditInput
} from '@salpland/protocol'
import { HostFailure } from './protocol'
import { ownWorldSession } from './worldSessionLifecycle'
import type { McStructureBlock, McStructureQuad, McStructureSize } from './contracts'
import { detectRuntimeKind } from './runtimeKind'
import {
  decodeWorldChunkOutcomesAsync,
  decodeWorldRegionOutcomesAsync
} from './worldPreviewDecoder'

/** Chunk-column and render-region geometry shared with the world service. */
export {
  WORLD_CHUNK_AXIS,
  WORLD_RENDER_REGION_AXIS,
  WORLD_RENDER_SECTION_HEIGHT
} from '@salpland/protocol'

/** World dimension identifiers mirrored from the Bedrock save format. */
export type WorldDimension = 'overworld' | 'nether' | 'the_end' | (string & {})

/** Dimension id as stored in chunk keys. */
export function dimensionId(dimension: WorldDimension): number {
  switch (dimension) {
    case 'overworld':
      return 0
    case 'nether':
      return 1
    case 'the_end':
      return 2
    default: {
      const value = Number(dimension)
      if (
        !/^[+-]?\d+$/.test(dimension) ||
        !Number.isInteger(value) ||
        value < -2147483648 ||
        value > 2147483647
      ) {
        throw new HostFailure({
          code: 'invalid-input',
          message: `Invalid world dimension: ${dimension}`,
          paths: [],
          causes: []
        })
      }
      return value
    }
  }
}

import type { WorldDimensionWire } from '@salpland/protocol'
export type { WorldDimensionWire } from '@salpland/protocol'

/** Renderable preview for one chunk column (mirrors `salp_world::ChunkPreview`). */
export type WorldChunkPreview = {
  x: number
  z: number
  dimension: WorldDimensionWire
  /** World Y of voxel row zero (`subChunkYMin * 16`); negative-safe. */
  yBase: number
  layerCount: number
  palette: McStructureBlock[]
  /** Packed x, y, z, width, height, palette, direction tuples. */
  packedQuads: Int32Array
  /** Packed local x, y, z, palette tuples. */
  packedPickBlocks: Uint32Array
  size: McStructureSize
}

/** One streamed column result; `error` replaces the preview on decode failure. */
export type WorldChunkOutcome = {
  x: number
  z: number
  error?: string
  preview?: WorldChunkPreview
}

/** Summary record for one populated chunk column. */
export type { WorldChunkSummary } from '@salpland/protocol'

export type { WorldDimensionDescriptor } from '@salpland/protocol'

/** Rust-owned metadata loaded while opening a world preview session. */
export type { WorldMetadata } from '@salpland/protocol'

export type { WorldRegionOccupancy } from '@salpland/protocol'

export type WorldRegionMeshGroup = {
  paletteIndex: number
  direction: McStructureQuad['direction']
  /** `0` solid opaque (no discard), `1` alpha-test cutout, `2` blended. */
  materialClass: 0 | 1 | 2
  /** Untextured fallback RGB (`0xRRGGBB`). */
  color: number
  /** Range of the mesh's quad records. */
  firstQuad: number
  quadCount: number
}

/** Whole-block coordinates relative to the mesh origin, plus its palette entry. */
export type VoxelModelInstance = { x: number; y: number; z: number; paletteIndex: number }

/**
 * Blocks whose authored model replaces fallback geometry, grouped into one
 * run per palette entry. Mirrors `binary::write_model_instances`.
 */
export type VoxelModelInstances = {
  /** `[paletteIndex, count]` pairs covering `cells` in order. */
  runs: Uint32Array
  /** Whole-block XYZ per instance, relative to the mesh origin. */
  cells: Int16Array
}

/**
 * Directly uploadable voxel quads shared by world and structure regions: one
 * four-word record per quad ([`VOXEL_QUAD_WORDS`], `writeRectQuad` in
 * `sceneBinary.ts`) that the terrain shader expands to its corners, normal,
 * texture coordinates and ambient light. Positions are in block sixteenths.
 * `expandQuadRecords` is the CPU reference, matching Rust's
 * `voxel_mesh_vertices`.
 */
export type VoxelGpuMesh = {
  quads: Uint32Array
  groups: WorldRegionMeshGroup[]
  modelInstances?: VoxelModelInstances
  bounds?: readonly [number, number, number, number, number, number] | null
}

export type WorldRegionPickColumn = {
  x: number
  z: number
  yBase: number
  layerCount: number
  packedPicks: Uint32Array
}

export type WorldRegionMesh = {
  regionX: number
  regionZ: number
  sectionY?: number
  /** Coarse level of detail (`1..=4`) of a whole-region mesh. */
  lod?: number
  palette: McStructureBlock[]
  quads: Uint32Array
  groups: WorldRegionMeshGroup[]
  modelInstances?: VoxelModelInstances
  pickColumns: WorldRegionPickColumn[]
  bounds: [number, number, number, number, number, number] | null
  /** Face-pair connectivity of a section (`salp_world::section_visibility`). */
  visibility: number
}

export type WorldRegionOutcome = {
  regionX: number
  regionZ: number
  sectionY?: number
  lod?: number
  error?: string
  mesh?: WorldRegionMesh
}

export type WorldRegionLoadOptions = {
  partitioned?: boolean
  /** Coarse level of detail (`1..=4`) for every requested region. */
  lod?: number
  /** Region X, 32-block section Y, region Z. */
  sections?: Array<[number, number, number]>
}

export type { WorldBlockEditInput } from '@salpland/protocol'

/** A retained world session. Edits stay staged until `save` is called. */
export type WorldPreviewSession = {
  sessionId: string
  name: string
  metadata: WorldMetadata
  /** What is damaged in the database. Such a world can only be looked at. */
  damage?: string
  listChunks: (dimension?: WorldDimension) => Promise<WorldChunkSummary[]>
  describeDimension: (dimension?: WorldDimension) => Promise<WorldDimensionDescriptor>
  listRegionOccupancy: (
    centerX: number,
    centerZ: number,
    radius: number,
    dimension?: WorldDimension
  ) => Promise<WorldRegionOccupancy[]>
  loadRegions: (
    regions: Array<[number, number]>,
    dimension?: WorldDimension,
    generation?: number,
    options?: WorldRegionLoadOptions
  ) => Promise<WorldRegionOutcome[]>
  loadChunks: (
    chunks: Array<[number, number]>,
    dimension?: WorldDimension,
    generation?: number
  ) => Promise<WorldChunkOutcome[]>
  cancelLoadsBefore: (generation: number) => void
  applyEdits: (
    edits: WorldBlockEditInput[],
    dimension?: WorldDimension
  ) => Promise<WorldEditSummary>
  /** Every block of an inclusive box, including blocks hidden inside terrain. */
  readBlocks: (
    min: [number, number, number],
    max: [number, number, number],
    dimension?: WorldDimension
  ) => Promise<WorldBlockReadResult>
  /** Commit all staged edits through the runtime's explicit save boundary. */
  save: () => Promise<number>
  /** Discard all staged edits without changing the world on disk. */
  revert: () => Promise<number>
  close: () => Promise<void>
}

const MAX_CHUNKS_PER_REQUEST = MAX_WORLD_CHUNKS_PER_REQUEST

/**
 * Open a configured world for streaming and editing.
 *
 * Desktop dispatches through Tauri commands; web uses the WASM snapshot
 * session over the project's File System Access handle. The path is confined
 * to the configured world roots before the database opens (desktop) or any
 * file is read (web).
 */
export async function openWorldSession(
  projectPath: string,
  worldPath: string,
  options: {
    webRoot?: FileSystemDirectoryHandle | null
    webWorldRoots?: readonly string[] | null
  } = {}
): Promise<WorldPreviewSession> {
  if (detectRuntimeKind() !== 'tauri') {
    if (!options.webRoot) {
      throw new Error('Opening worlds on the web requires the project folder handle.')
    }
    const { openWebWorldSession } = await import('./webAdapter')
    return openWebWorldSession(options.webRoot, worldPath, options.webWorldRoots)
  }
  const { tauriServiceRequest } = await import('./tauriServiceTransport')
  // Meshes arrive inline in the IPC reply; a worker decodes them off the UI thread.
  const meshes = async (request: WorldPreviewLoad) =>
    (await tauriServiceRequest({ domain: 'world', request })).meshes
  return openServiceWorldSession({ request: tauriServiceRequest }, projectPath, worldPath, {
    chunks: async request => decodeWorldChunkOutcomesAsync(await meshes(request)),
    regions: async request => decodeWorldRegionOutcomesAsync(await meshes(request))
  })
}

/** A preview load; its reply carries encoded meshes. */
type WorldPreviewLoad = Extract<
  import('@salpland/protocol').WorldRequest,
  { type: 'loadChunks' | 'loadRegions' }
>

/** Session operations are identical across hosts; mesh decoding and release belong to the transport. */
export async function openServiceWorldSession(
  client: Pick<import('./serviceClient').ServiceClient, 'request'>,
  projectPath: string,
  worldPath: string,
  transport: {
    chunks: (request: WorldPreviewLoad) => Promise<WorldChunkOutcome[]>
    regions: (request: WorldPreviewLoad) => Promise<WorldRegionOutcome[]>
    release?: () => void
  }
): Promise<WorldPreviewSession> {
  const world = <T extends import('@salpland/protocol').WorldRequest>(request: T) =>
    client.request({ domain: 'world', request })
  let opened
  try {
    opened = await world({ type: 'openSession', projectPath, worldPath })
  } catch (error) {
    try {
      transport.release?.()
    } catch (cleanup) {
      throw new AggregateError([error, cleanup], 'World session opening and cleanup failed')
    }
    throw error
  }
  const sessionId = opened.sessionId
  const dimension = (value?: WorldDimension) => (value === undefined ? null : dimensionId(value))
  return ownWorldSession({
    sessionId,
    name: opened.name,
    metadata: opened.metadata,
    damage: opened.damage,
    listChunks: async value =>
      (await world({ type: 'listChunks', sessionId, dimension: dimension(value) })).summaries,
    describeDimension: async value =>
      servicePayload(
        await world({ type: 'describeDimension', sessionId, dimension: dimension(value) })
      ),
    listRegionOccupancy: async (centerX, centerZ, radius, value) =>
      (
        await world({
          type: 'listRegionOccupancy',
          sessionId,
          request: { centerX, centerZ, radius, dimension: dimension(value) }
        })
      ).occupancy,
    loadChunks: async (chunks, value, generation = 0) => {
      if (chunks.length > MAX_CHUNKS_PER_REQUEST)
        throw new HostFailure({
          code: 'invalid-input',
          message:
            'requesting ' +
            chunks.length +
            ' chunks exceeds the ' +
            MAX_CHUNKS_PER_REQUEST +
            ' per-call limit',
          paths: [],
          causes: []
        })
      return transport.chunks({
        type: 'loadChunks',
        sessionId,
        request: { chunks, dimension: dimension(value), generation }
      })
    },
    loadRegions: async (regions, value, generation = 0, options) => {
      return transport.regions({
        type: 'loadRegions',
        sessionId,
        request: {
          regions,
          partitioned: false,
          sections: [],
          ...options,
          dimension: dimension(value),
          generation
        }
      })
    },
    cancelLoadsBefore: generation =>
      world({ type: 'cancelChunkLoads', sessionId, generation }).then(() => undefined),
    applyEdits: async (edits, value) => {
      if (edits.length === 0) return { subChunksTouched: 0, voxelsChanged: 0 }
      if (edits.length > MAX_WORLD_EDITS_PER_REQUEST)
        throw new HostFailure({
          code: 'invalid-input',
          message:
            'requesting ' +
            edits.length +
            ' edits exceeds the ' +
            MAX_WORLD_EDITS_PER_REQUEST +
            ' per-call limit',
          paths: [],
          causes: []
        })
      return servicePayload(
        await world({
          type: 'applyEdits',
          sessionId,
          dimension: dimension(value),
          edits: edits.map(edit => ({
            ...edit,
            erase: edit.erase ?? false,
            paletteIndex: edit.paletteIndex ?? null,
            block: edit.block ?? null
          }))
        })
      )
    },
    readBlocks: async (min, max, value) =>
      servicePayload(
        await world({ type: 'readBlocks', sessionId, min, max, dimension: dimension(value) })
      ),
    save: async () => (await world({ type: 'saveSession', sessionId })).revision,
    revert: async () => (await world({ type: 'revertSession', sessionId })).revision,
    close: async () => {
      const errors: unknown[] = []
      try {
        await world({ type: 'closeSession', sessionId })
      } catch (error) {
        errors.push(error)
      }
      try {
        transport.release?.()
      } catch (error) {
        errors.push(error)
      }
      if (errors.length === 1) throw errors[0]
      if (errors.length) throw new AggregateError(errors, 'World session cleanup failed')
    }
  })
}

export { listConfiguredWorlds } from './worldSync'
