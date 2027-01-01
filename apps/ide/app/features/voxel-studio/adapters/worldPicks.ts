import {
  WORLD_CHUNK_AXIS as CHUNK,
  WORLD_RENDER_SECTION_HEIGHT as SECTION_HEIGHT
} from '@salplabs/protocol'
import type { McStructureBlock, WorldRegionMesh } from '@salplabs/ide-runtime/protocol'
import { blockKey, isAirBlock, type Box, type Cell, type StudioBlock } from '../engine/studioTypes'
import {
  createPackedWorldPickTable,
  worldPickPaletteAt,
  type WorldPickTable
} from '~/features/world/model/worldPickTable'

type PickEntry = { table: WorldPickTable; palette: McStructureBlock[]; solidMask: Uint8Array }

export function createWorldPicks() {
  const tables = new Map<number, Map<number, Map<number | undefined, PickEntry>>>()
  // Distinct non-air blocks named by loaded picks, by first sight, and how
  // many loaded picks name each, so `usedBlocks` never walks the picks.
  const blockIds = new Map<string, number>()
  const blockList: StudioBlock[] = []
  let blockCounts = new Uint32Array(64)
  let pickBounds: Box | null = null
  let boundsDirty = false

  function tableAt(x: number, y: number, z: number) {
    const sections = tables.get(Math.floor(z / CHUNK))?.get(Math.floor(x / CHUNK))
    return sections?.get(Math.floor(y / SECTION_HEIGHT)) ?? sections?.get(undefined)
  }

  function blockAt(cell: Cell): StudioBlock | null {
    const entry = tableAt(cell.x, cell.y, cell.z)
    if (!entry) return null
    const index = worldPickPaletteAt(entry.table, cell.x, cell.y, cell.z)
    return index !== undefined && entry.solidMask[index] === 1
      ? (entry.palette[index] ?? null)
      : null
  }

  function isSolid(x: number, y: number, z: number): boolean {
    const entry = tableAt(x, y, z)
    if (!entry) return false
    const index = worldPickPaletteAt(entry.table, x, y, z)
    return index !== undefined && entry.solidMask[index] === 1
  }

  function ensureBounds(): Box | null {
    if (boundsDirty) {
      boundsDirty = false
      recomputeBounds()
    }
    return pickBounds
  }

  function recomputeBounds() {
    let box: Box | null = null
    for (const row of tables.values()) {
      for (const sections of row.values()) {
        for (const { table } of sections.values()) {
          const bounds = table.bounds
          if (!bounds) continue
          if (!box) {
            box = {
              min: { ...bounds.min },
              max: { x: bounds.max.x - 1, y: bounds.max.y - 1, z: bounds.max.z - 1 }
            }
            continue
          }
          box.min.x = Math.min(box.min.x, bounds.min.x)
          box.min.y = Math.min(box.min.y, bounds.min.y)
          box.min.z = Math.min(box.min.z, bounds.min.z)
          box.max.x = Math.max(box.max.x, bounds.max.x - 1)
          box.max.y = Math.max(box.max.y, bounds.max.y - 1)
          box.max.z = Math.max(box.max.z, bounds.max.z - 1)
        }
      }
    }
    pickBounds = box
  }

  function add(mesh: WorldRegionMesh) {
    boundsDirty = true
    countBlocks(mesh, true)
    if (mesh.pickColumns.length) {
      const solidMask = new Uint8Array(mesh.palette.length)
      for (let index = 0; index < mesh.palette.length; index++) {
        if (!isAirBlock(mesh.palette[index])) solidMask[index] = 1
      }
      for (const column of mesh.pickColumns) {
        let row = tables.get(column.z)
        if (!row) {
          row = new Map()
          tables.set(column.z, row)
        }
        let sections = row.get(column.x)
        if (!sections) {
          sections = new Map()
          row.set(column.x, sections)
        }
        sections.set(mesh.sectionY, {
          table: createPackedWorldPickTable({
            chunkX: column.x,
            chunkZ: column.z,
            yBase: column.yBase,
            layerCount: column.layerCount,
            picks: column.packedPicks
          }),
          palette: mesh.palette,
          solidMask
        })
      }
    }
  }

  /** Add or subtract a section's picks from the per-block counts. */
  function countBlocks(mesh: WorldRegionMesh, add: boolean) {
    if (!mesh.pickColumns.length) return
    const perEntry = new Uint32Array(mesh.palette.length)
    for (const column of mesh.pickColumns) {
      const picks = column.packedPicks
      for (let offset = 1; offset < picks.length; offset += 2) perEntry[picks[offset]!]!++
    }
    for (let index = 0; index < perEntry.length; index++) {
      const count = perEntry[index]!
      if (!count) continue
      const block = mesh.palette[index]!
      if (isAirBlock(block)) continue
      const key = blockKey(block)
      let id = blockIds.get(key)
      if (id === undefined) {
        id = blockList.length
        blockIds.set(key, id)
        blockList.push(block)
        if (id >= blockCounts.length) {
          const grown = new Uint32Array(blockCounts.length * 2)
          grown.set(blockCounts)
          blockCounts = grown
        }
      }
      blockCounts[id] = add ? blockCounts[id]! + count : blockCounts[id]! - count
    }
  }

  function removePickColumns(mesh: WorldRegionMesh | undefined) {
    if (!mesh) return
    boundsDirty = true
    countBlocks(mesh, false)
    for (const column of mesh.pickColumns) {
      const row = tables.get(column.z)
      const sections = row?.get(column.x)
      sections?.delete(mesh.sectionY)
      if (sections && sections.size === 0) row?.delete(column.x)
      if (row && row.size === 0) tables.delete(column.z)
    }
  }

  function usedBlocks(): StudioBlock[] {
    const ids: number[] = []
    for (let id = 0; id < blockList.length; id++) if (blockCounts[id]) ids.push(id)
    return ids
      .sort((a, b) => blockCounts[b]! - blockCounts[a]! || a - b)
      .slice(0, 64)
      .map(id => blockList[id]!)
  }

  function clear() {
    tables.clear()
    blockCounts.fill(0)
    pickBounds = null
    boundsDirty = false
  }

  return {
    add,
    remove: removePickColumns,
    clear,
    bounds: ensureBounds,
    blockAt,
    isSolid,
    usedBlocks
  }
}
