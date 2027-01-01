import { extrudeRegion, floodCells, MAX_OPERATION_CELLS } from '../engine/shapes'
import {
  boundsOfCells,
  boxContains,
  cellKey,
  FACE_NORMALS,
  isAirBlock,
  sameBlock,
  type Cell,
  type Face
} from '../engine/studioTypes'
import {
  ERASE_COLOR,
  PLACE_COLOR,
  SELECT_COLOR,
  unitBox,
  type StudioTool,
  type ToolHost,
  type ToolPointer
} from './toolTypes'

const PREVIEW_LIMIT = 16_384

function planeOf(face: Face): 'x' | 'y' | 'z' {
  const normal = FACE_NORMALS[face]
  return normal.x ? 'x' : normal.y ? 'y' : 'z'
}

/**
 * Bucket fill. Click a block to replace every connected block of the same
 * kind; with "Fill air" the empty pocket in front of the clicked face is
 * filled instead. An active selection bounds the fill.
 */
export function createFillTool(host: ToolHost): StudioTool {
  let hoverKey = ''

  function region(
    pointer: ToolPointer,
    limit: number
  ): { cells: Cell[]; truncated: boolean; air: boolean } | null {
    const hit = pointer.hit
    if (!hit) return null
    const options = host.options().fill
    const selection = host.selection()
    const inside = (cell: Cell) =>
      host.canEdit(cell) && (!selection || boxContains(selection, cell))
    const plane = options.connected === '2d' ? planeOf(hit.face) : null
    if (options.replaceAir) {
      const seed = hit.adjacent
      const result = floodCells(seed, cell => inside(cell) && isAirBlock(host.blockAt(cell)), {
        plane,
        limit
      })
      return { ...result, air: true }
    }
    const material = host.blockAt(hit.cell)
    const result = floodCells(
      hit.cell,
      cell => inside(cell) && sameBlock(host.blockAt(cell), material),
      { plane, limit }
    )
    return { ...result, air: false }
  }

  return {
    pointerMove(pointer, dragging) {
      if (dragging) return
      const key = pointer.hit ? `${cellKey(pointer.hit.cell)}:${pointer.hit.face}` : ''
      if (key === hoverKey) return
      hoverKey = key
      const found = region(pointer, PREVIEW_LIMIT)
      if (!found || !found.cells.length) {
        host.setPreview(null)
        host.setHint(null)
        return
      }
      host.setPreview({
        cells: found.cells,
        block: host.activeBlock(),
        bounds: boundsOfCells(found.cells)
      })
      host.setHint(
        found.truncated
          ? found.air && !host.selection()
            ? 'This space is open. Select a region first to bound the fill.'
            : `More than ${PREVIEW_LIMIT.toLocaleString()} blocks · click to fill`
          : `Fill ${found.cells.length.toLocaleString()} blocks · click to apply`
      )
    },
    async pointerDown(pointer) {
      const block = host.activeBlock()
      if (!block) {
        host.notify('Choose a block first.', 'error')
        return
      }
      const found = region(pointer, MAX_OPERATION_CELLS)
      if (!found || !found.cells.length) return
      if (found.truncated) {
        host.notify(
          found.air && !host.selection()
            ? 'This space is not enclosed. Select a region first to bound the fill.'
            : `The connected area exceeds ${MAX_OPERATION_CELLS.toLocaleString()} blocks. Select a smaller region first.`,
          'error'
        )
        return
      }
      hoverKey = ''
      host.setPreview(null)
      await host.commit(
        found.cells.map(cell => ({ ...cell, block })),
        'Fill',
        found.air ? 'place' : undefined
      )
    },
    cursor(pointer) {
      if (!pointer?.hit) return null
      const air = host.options().fill.replaceAir
      return {
        box: unitBox(air ? pointer.hit.adjacent : pointer.hit.cell),
        face: air ? null : pointer.hit.face,
        color: PLACE_COLOR
      }
    },
    cancel() {
      hoverKey = ''
      host.setPreview(null)
      host.setHint(null)
      return false
    },
    deactivate() {
      hoverKey = ''
      host.setPreview(null)
      host.setHint(null)
    }
  }
}

/**
 * Push or pull a surface: the connected face of identical blocks under the
 * pointer grows by one layer per step. Drag outward for several layers;
 * Shift+click (or right-click) removes the surface layer instead.
 */
export function createExtrudeTool(host: ToolHost): StudioTool {
  let source: { cells: Cell[]; face: Face; block: ReturnType<ToolHost['blockAt']> } | null = null
  let layers = 1
  let hoverKey = ''

  function surface(pointer: ToolPointer) {
    const hit = pointer.hit
    if (!hit) return null
    const block = host.blockAt(hit.cell)
    if (isAirBlock(block)) return null
    const selection = host.selection()
    const cells = extrudeRegion(
      hit.cell,
      hit.face,
      cell => (!selection || boxContains(selection, cell)) && sameBlock(host.blockAt(cell), block),
      cell => isAirBlock(host.blockAt(cell))
    )
    return { cells, face: hit.face, block }
  }

  function grown(count: number): Cell[] {
    if (!source) return []
    const normal = FACE_NORMALS[source.face]
    const result: Cell[] = []
    for (let layer = 1; layer <= count; layer++) {
      for (const cell of source.cells) {
        const next = {
          x: cell.x + normal.x * layer,
          y: cell.y + normal.y * layer,
          z: cell.z + normal.z * layer
        }
        if (host.canEdit(next) && isAirBlock(host.blockAt(next))) result.push(next)
      }
    }
    return result
  }

  function showHover(pointer: ToolPointer) {
    const key = pointer.hit ? `${cellKey(pointer.hit.cell)}:${pointer.hit.face}` : ''
    if (key === hoverKey) return
    hoverKey = key
    const found = surface(pointer)
    if (!found?.cells.length) {
      host.setPreview(null)
      host.setHint(null)
      return
    }
    host.setPreview({ cells: found.cells, block: found.block, bounds: boundsOfCells(found.cells) })
    host.setHint(
      `${found.cells.length.toLocaleString()} faces · drag out to extrude · Shift+click to push in`
    )
  }

  async function intrude(pointer: ToolPointer) {
    const found = surface(pointer)
    if (!found?.cells.length) return
    await host.commit(
      found.cells.map(cell => ({ ...cell, block: null })),
      'Push in'
    )
  }

  return {
    pointerDown(pointer) {
      if (pointer.shift) {
        void intrude(pointer)
        return
      }
      const found = surface(pointer)
      if (!found?.cells.length) return
      source = found
      layers = 1
      host.setPreview({ cells: grown(layers), block: found.block })
    },
    pointerMove(pointer, dragging) {
      if (!dragging || !source) {
        if (!dragging) showHover(pointer)
        return
      }
      const normal = FACE_NORMALS[source.face]
      const axis = normal.x ? 'x' : normal.y ? 'y' : 'z'
      const bounds = boundsOfCells(source.cells)!
      const anchor = {
        x: (bounds.min.x + bounds.max.x + 1) / 2,
        y: (bounds.min.y + bounds.max.y + 1) / 2,
        z: (bounds.min.z + bounds.max.z + 1) / 2
      }
      const parameter = host.rayAxis(pointer.ray, anchor, axis)
      if (parameter === null) return
      const sign = normal[axis]
      layers = Math.max(1, Math.min(64, Math.round(parameter * sign)))
      const cells = grown(layers)
      host.setPreview({ cells, block: source.block })
      host.setHint(
        `Extrude ${layers} layer${layers === 1 ? '' : 's'} · ${cells.length.toLocaleString()} blocks`
      )
    },
    async pointerUp() {
      if (!source) return
      const block = source.block
      const cells = grown(layers)
      source = null
      hoverKey = ''
      host.setPreview(null)
      host.setHint(null)
      if (cells.length && block)
        await host.commit(
          cells.map(cell => ({ ...cell, block })),
          'Extrude',
          'place'
        )
    },
    secondaryClick(pointer) {
      void intrude(pointer)
    },
    cursor(pointer) {
      return pointer?.hit
        ? {
            box: unitBox(pointer.hit.cell),
            face: pointer.hit.face,
            color: pointer.shift ? ERASE_COLOR : SELECT_COLOR
          }
        : null
    },
    cancel() {
      const had = !!source
      source = null
      hoverKey = ''
      host.setPreview(null)
      host.setHint(null)
      return had
    },
    deactivate() {
      source = null
      hoverKey = ''
      host.setPreview(null)
      host.setHint(null)
    }
  }
}

/** Sample the block under the pointer into the active hotbar slot. */
export function createPickTool(host: ToolHost): StudioTool {
  return {
    pointerDown(pointer) {
      if (!pointer.hit) return
      const block = host.blockAt(pointer.hit.cell)
      if (block && !isAirBlock(block)) host.pickBlock(block)
    },
    cursor(pointer) {
      return pointer?.hit
        ? { box: unitBox(pointer.hit.cell), face: pointer.hit.face, color: SELECT_COLOR }
        : null
    }
  }
}
