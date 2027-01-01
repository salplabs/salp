import { WORLD_CHUNK_AXIS } from '@salplabs/protocol'
import { mapConcurrent } from '@salplabs/task-queue'
import type {
  WorldBlockEditInput,
  WorldBlockReadResult,
  WorldDimension,
  WorldPreviewSession
} from '@salplabs/ide-runtime/protocol'

export type WorldDraftCell = {
  dimension: WorldDimension
  before: WorldBlockEditInput
  after: WorldBlockEditInput
}

export type WorldDraft = { version: 1; worldPath: string; cells: WorldDraftCell[] }
const MAX_DRAFT_CELLS = 1_000_000
const CONCURRENT_COLUMN_READS = 8

export function worldDraftCellKey(
  cell: Pick<WorldBlockEditInput, 'x' | 'y' | 'z'>,
  dimension: WorldDimension
): string {
  return `${dimension}:${cell.x},${cell.y},${cell.z}`
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  return `{${Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
    .join(',')}}`
}

export function worldVoxelData(read: WorldBlockReadResult, offset: number) {
  const data = read.voxelData?.[offset]
  const index = read.secondaryIndices?.[offset]
  if (!index) return data
  const secondaryBlock = read.palette[index]
  if (!secondaryBlock) throw new Error('World read omitted a secondary block definition.')
  if (secondaryBlock.name === 'minecraft:air' && !secondaryBlock.paletteNbt) return data
  return { ...data, secondaryBlock }
}

export function sameWorldDraftCell(a: WorldBlockEditInput, b: WorldBlockEditInput): boolean {
  return (
    canonical(a.block) === canonical(b.block) &&
    canonical(a.voxelData ?? {}) === canonical(b.voxelData ?? {})
  )
}

/**
 * Read exact cells in bounded column boxes, including NBT attachments. Cells
 * of one column share their block objects; treat the result as immutable.
 */
export async function readWorldDraftCells(
  session: WorldPreviewSession,
  cells: readonly WorldBlockEditInput[],
  dimension: WorldDimension
): Promise<Map<string, WorldBlockEditInput>> {
  const columns = new Map<string, WorldBlockEditInput[]>()
  for (const cell of cells) {
    const key = `${Math.floor(cell.x / WORLD_CHUNK_AXIS)},${Math.floor(cell.z / WORLD_CHUNK_AXIS)}`
    const column = columns.get(key) ?? []
    column.push(cell)
    columns.set(key, column)
  }
  const result = new Map<string, WorldBlockEditInput>()
  await mapConcurrent([...columns.values()], CONCURRENT_COLUMN_READS, async column => {
    const min: [number, number, number] = [Infinity, Infinity, Infinity]
    const max: [number, number, number] = [-Infinity, -Infinity, -Infinity]
    for (const cell of column) {
      const point = [cell.x, cell.y, cell.z]
      for (const i of [0, 1, 2] as const) {
        min[i] = Math.min(min[i], point[i]!)
        max[i] = Math.max(max[i], point[i]!)
      }
    }
    const read = await session.readBlocks(min, max, dimension)
    // The copies keep the result independent of the host's response.
    const palette = read.palette.map(clone)
    const sizeY = max[1] - min[1] + 1
    const sizeZ = max[2] - min[2] + 1
    for (const cell of column) {
      const offset = ((cell.x - min[0]) * sizeY + cell.y - min[1]) * sizeZ + cell.z - min[2]
      const block = palette[read.indices[offset] ?? -1]
      if (!block) throw new Error('World recovery read omitted a block definition.')
      const voxelData = worldVoxelData(read, offset)
      result.set(worldDraftCellKey(cell, dimension), {
        x: cell.x,
        y: cell.y,
        z: cell.z,
        block,
        voxelData: voxelData ? clone(voxelData) : {}
      })
    }
  })
  return result
}

type BaselineEntry = {
  dimension: WorldDimension
  cell: WorldBlockEditInput
  /** The whole batch read that holds this cell's original value. */
  batch: Promise<Map<string, WorldBlockEditInput>>
}

/** Retained by the resource, independently of viewport and undo lifetimes. */
export class WorldDraftJournal {
  private readonly baseline = new Map<string, BaselineEntry>()
  private readonly changed = new Set<string>()

  async rememberBefore(
    session: WorldPreviewSession,
    edits: readonly WorldBlockEditInput[],
    dimension: WorldDimension
  ): Promise<void> {
    const previous = new Set<BaselineEntry['batch']>()
    const fresh: WorldBlockEditInput[] = []
    const freshKeys: string[] = []
    for (const cell of edits) {
      const key = worldDraftCellKey(cell, dimension)
      const existing = this.baseline.get(key)
      if (existing) previous.add(existing.batch)
      else {
        fresh.push(cell)
        freshKeys.push(key)
      }
    }
    if (!fresh.length) {
      await Promise.all(previous)
      return
    }
    const batch = readWorldDraftCells(session, fresh, dimension)
    // Install the batch before the first await so concurrent writes share the
    // same original values, even if their host acknowledgements arrive later.
    for (let index = 0; index < fresh.length; index++) {
      const { x, y, z } = fresh[index]!
      this.baseline.set(freshKeys[index]!, { dimension, cell: { x, y, z }, batch })
    }
    try {
      await Promise.all([batch, ...previous])
    } catch (cause) {
      for (const key of freshKeys) this.baseline.delete(key)
      throw cause
    }
  }

  markChanged(edits: readonly WorldBlockEditInput[], dimension: WorldDimension) {
    for (const cell of edits) this.changed.add(worldDraftCellKey(cell, dimension))
  }

  clear() {
    this.baseline.clear()
    this.changed.clear()
  }

  async capture(session: WorldPreviewSession, worldPath: string): Promise<WorldDraft> {
    const groups = new Map<WorldDimension, BaselineEntry[]>()
    for (const key of this.changed) {
      const entry = this.baseline.get(key)
      if (!entry) continue
      const group = groups.get(entry.dimension) ?? []
      group.push(entry)
      groups.set(entry.dimension, group)
    }
    const cells: WorldDraftCell[] = []
    for (const [dimension, entries] of groups) {
      const after = await readWorldDraftCells(
        session,
        entries.map(entry => entry.cell),
        dimension
      )
      const baselines = new Map<BaselineEntry['batch'], Map<string, WorldBlockEditInput>>()
      for (const { batch } of entries) if (!baselines.has(batch)) baselines.set(batch, await batch)
      for (const { cell, batch } of entries) {
        const key = worldDraftCellKey(cell, dimension)
        const before = baselines.get(batch)!.get(key)!
        const current = after.get(key)!
        if (!sameWorldDraftCell(before, current)) cells.push({ dimension, before, after: current })
      }
    }
    return { version: 1, worldPath, cells }
  }
}

function validEdit(value: unknown): value is WorldBlockEditInput {
  if (!value || typeof value !== 'object') return false
  const edit = value as WorldBlockEditInput
  if (
    ![edit.x, edit.y, edit.z].every(
      n => Number.isSafeInteger(n) && n >= -2_147_483_648 && n <= 2_147_483_647
    )
  )
    return false
  if (!edit.block || typeof edit.block.name !== 'string' || !edit.block.name) return false
  if (edit.voxelData !== undefined) {
    const data = edit.voxelData
    if (!data || typeof data !== 'object' || data.transform) return false
    const bytes = (value: unknown): boolean =>
      Array.isArray(value) &&
      value.length <= 128 * 1024 * 1024 &&
      value.every(n => Number.isInteger(n) && n >= 0 && n <= 255)
    if (data.positionData !== undefined && !bytes(data.positionData)) return false
    if (
      data.entities !== undefined &&
      (!Array.isArray(data.entities) || !data.entities.every(bytes))
    )
      return false
  }
  return true
}

export function parseWorldDraft(value: unknown, worldPath: string): WorldDraft | null {
  if (!value || typeof value !== 'object') return null
  const draft = value as WorldDraft
  if (
    draft.version !== 1 ||
    draft.worldPath !== worldPath ||
    !Array.isArray(draft.cells) ||
    draft.cells.length > MAX_DRAFT_CELLS
  )
    return null
  const seen = new Set<string>()
  for (const cell of draft.cells) {
    if (
      !cell ||
      typeof cell.dimension !== 'string' ||
      !validEdit(cell.before) ||
      !validEdit(cell.after)
    )
      return null
    if (
      cell.before.x !== cell.after.x ||
      cell.before.y !== cell.after.y ||
      cell.before.z !== cell.after.z
    )
      return null
    const key = worldDraftCellKey(cell.before, cell.dimension)
    if (seen.has(key)) return null
    seen.add(key)
  }
  return clone(draft)
}
