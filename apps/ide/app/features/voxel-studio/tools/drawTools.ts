import { brushCells, lineCells, MAX_OPERATION_CELLS, strokeCells } from '../engine/shapes'
import {
  boundsOfCells,
  cellKey,
  isAirBlock,
  sameBlock,
  type Box,
  type Cell,
  type Face,
  type StudioBlock,
  type StudioEdit
} from '../engine/studioTypes'
import { orientBlock } from '../engine/blockFacing'
import {
  ERASE_COLOR,
  PLACE_COLOR,
  placeTarget,
  unitBox,
  type StudioTool,
  type DrawMode,
  type ToolHost,
  type ToolPointer
} from './toolTypes'

const NEIGHBORS: Cell[] = [
  { x: 1, y: 0, z: 0 },
  { x: -1, y: 0, z: 0 },
  { x: 0, y: 1, z: 0 },
  { x: 0, y: -1, z: 0 },
  { x: 0, y: 0, z: 1 },
  { x: 0, y: 0, z: -1 }
]

/** Accumulates the cells of one drag so a whole stroke is one undo step. */
function createStroke(host: ToolHost, accepts: (cell: Cell) => boolean = () => true) {
  const cells = new Map<string, Cell>()
  let mode: DrawMode = 'place'
  let last: Cell | null = null
  let facing: Face | null = null

  /** The active block, turned toward the stroke's facing when it is directional. */
  function strokeBlock(): StudioBlock | null {
    const block = host.activeBlock()
    return block && facing ? orientBlock(block, facing) : block
  }

  function add(list: Iterable<Cell>) {
    for (const cell of list) {
      if (cells.size >= MAX_OPERATION_CELLS) break
      if (!host.canEdit(cell) || !accepts(cell)) continue
      cells.set(cellKey(cell), cell)
    }
    show()
  }

  function show() {
    host.setPreview({ cells: [...cells.values()], block: mode === 'erase' ? null : strokeBlock() })
  }

  return {
    get active() {
      return last !== null || cells.size > 0
    },
    get last() {
      return last
    },
    start(nextMode: DrawMode, nextFacing: Face | null = null) {
      cells.clear()
      mode = nextMode
      last = null
      facing = nextFacing
    },
    add,
    moveTo(cell: Cell, footprint: (center: Cell) => Cell[]) {
      for (const point of strokeCells(last, cell)) add(footprint(point))
      last = cell
    },
    async commit(label: string) {
      const block = strokeBlock()
      const list = [...cells.values()]
      cells.clear()
      last = null
      host.setPreview(null)
      if (!list.length) return
      if (mode !== 'erase' && !block) {
        host.notify('Choose a block first: press 1–9 or open the Blocks panel.', 'error')
        return
      }
      const edits: StudioEdit[] = list.map(cell => ({
        ...cell,
        block: mode === 'erase' ? null : block
      }))
      if (mode === 'place') await host.commit(edits, label, 'place')
      else await host.commit(edits, label)
    },
    cancel() {
      const had = cells.size > 0
      cells.clear()
      last = null
      host.setPreview(null)
      return had
    }
  }
}

/** Click to place one block on the face under the pointer, drag to draw. */
export function createPencilTool(host: ToolHost): StudioTool {
  // Interpolated drag/Shift-click paths can cross solid cells even when the
  // pointer targets empty space beside a face. Place must preserve those cells.
  const stroke = createStroke(
    host,
    cell => host.options().pencil.mode !== 'place' || isAirBlock(host.blockAt(cell))
  )
  let lastCommitted: Cell | null = null

  function target(pointer: ToolPointer): Cell | null {
    const mode = host.options().pencil.mode
    return mode === 'place' ? placeTarget(pointer) : (pointer.hit?.cell ?? null)
  }

  /**
   * Directional blocks (jigsaws, observers, …) point away from the surface
   * under the pointer: out of the clicked face when placing or painting.
   */
  function facingFor(pointer: ToolPointer): Face {
    const chosen = host.options().pencil.facing
    if (chosen && chosen !== 'auto') return chosen
    if (pointer.hit) return pointer.hit.face
    return pointer.planeAxis === 'y' ? 'up' : pointer.planeAxis === 'z' ? 'south' : 'east'
  }

  return {
    pointerDown(pointer) {
      const mode = host.options().pencil.mode
      const cell = target(pointer)
      if (!cell) return
      stroke.start(mode, facingFor(pointer))
      if (pointer.shift && lastCommitted) {
        stroke.add(lineCells(lastCommitted, cell))
      }
      stroke.moveTo(cell, center => [center])
    },
    pointerMove(pointer, dragging) {
      if (!dragging || !stroke.active) return
      const cell = target(pointer)
      if (cell) stroke.moveTo(cell, center => [center])
    },
    pointerUp() {
      if (!stroke.active) return
      lastCommitted = stroke.last
      const mode = host.options().pencil.mode
      void stroke.commit(mode === 'erase' ? 'Erase' : mode === 'paint' ? 'Paint' : 'Place')
    },
    secondaryClick(pointer) {
      if (!pointer.hit) return
      void host.commit([{ ...pointer.hit.cell, block: null }], 'Erase')
    },
    cursor(pointer) {
      if (!pointer) return null
      const mode = host.options().pencil.mode
      const cell = target(pointer)
      if (!cell) return null
      return {
        box: unitBox(cell),
        face: mode === 'place' ? null : (pointer.hit?.face ?? null),
        color: mode === 'erase' ? ERASE_COLOR : PLACE_COLOR
      }
    },
    cancel: () => stroke.cancel()
  }
}

/** Sphere/cube/cylinder brush that adds, paints surfaces, or erases. */
export function createBrushTool(host: ToolHost): StudioTool {
  const stroke = createStroke(host)

  function center(pointer: ToolPointer): Cell | null {
    const mode = host.options().brush.mode
    return mode === 'place' ? placeTarget(pointer) : (pointer.hit?.cell ?? null)
  }

  function footprint(point: Cell): Cell[] {
    const options = host.options().brush
    const cells = brushCells(point, options.radius, options.shape)
    if (options.mode === 'place') return cells.filter(cell => isAirBlock(host.blockAt(cell)))
    if (options.mode === 'erase') return cells.filter(cell => !isAirBlock(host.blockAt(cell)))
    // Paint only visible surface blocks so interiors are untouched.
    const block = host.activeBlock()
    return cells.filter(cell => {
      const current = host.blockAt(cell)
      if (isAirBlock(current) || sameBlock(current, block)) return false
      return NEIGHBORS.some(offset =>
        isAirBlock(
          host.blockAt({ x: cell.x + offset.x, y: cell.y + offset.y, z: cell.z + offset.z })
        )
      )
    })
  }

  return {
    pointerDown(pointer) {
      const cell = center(pointer)
      if (!cell) return
      stroke.start(host.options().brush.mode)
      stroke.moveTo(cell, footprint)
    },
    pointerMove(pointer, dragging) {
      if (!dragging || !stroke.active) return
      const cell = center(pointer)
      if (cell) stroke.moveTo(cell, footprint)
    },
    pointerUp() {
      if (!stroke.active) return
      const mode = host.options().brush.mode
      void stroke.commit(
        mode === 'erase' ? 'Brush erase' : mode === 'paint' ? 'Brush paint' : 'Brush'
      )
    },
    secondaryClick(pointer) {
      if (!pointer.hit) return
      const options = host.options().brush
      const cells = brushCells(pointer.hit.cell, options.radius, options.shape).filter(
        cell => host.canEdit(cell) && !isAirBlock(host.blockAt(cell))
      )
      if (cells.length)
        void host.commit(
          cells.map(cell => ({ ...cell, block: null })),
          'Brush erase'
        )
    },
    cursor(pointer) {
      if (!pointer) return null
      const cell = center(pointer)
      if (!cell) return null
      const radius = host.options().brush.radius
      const box: Box = {
        min: { x: cell.x - radius, y: cell.y - radius, z: cell.z - radius },
        max: { x: cell.x + radius, y: cell.y + radius, z: cell.z + radius }
      }
      return {
        box,
        face: null,
        color: host.options().brush.mode === 'erase' ? ERASE_COLOR : PLACE_COLOR
      }
    },
    cancel: () => stroke.cancel()
  }
}

/** Click a start and an end point; the line is previewed in between. */
export function createLineTool(host: ToolHost): StudioTool {
  let start: Cell | null = null
  let end: Cell | null = null
  let dragged = false

  function cells(): Cell[] {
    if (!start || !end) return []
    return lineCells(start, end, host.options().line.thickness).filter(cell => host.canEdit(cell))
  }

  function show() {
    const list = cells()
    host.setPreview(
      list.length ? { cells: list, block: host.activeBlock(), bounds: boundsOfCells(list) } : null
    )
    host.setHint(start ? `Line ${list.length} blocks · click to finish · Esc cancels` : null)
  }

  async function finish() {
    const list = cells()
    start = null
    end = null
    host.setPreview(null)
    host.setHint(null)
    const block = host.activeBlock()
    if (!list.length) return
    if (!block) {
      host.notify('Choose a block first.', 'error')
      return
    }
    await host.commit(
      list.map(cell => ({ ...cell, block })),
      'Line'
    )
  }

  return {
    pointerDown(pointer) {
      const cell = placeTarget(pointer)
      if (!cell) return
      dragged = false
      if (!start) {
        start = cell
        end = cell
        show()
      } else {
        end = cell
        void finish()
      }
    },
    pointerMove(pointer, dragging) {
      if (!start) return
      const cell = placeTarget(pointer)
      if (!cell) return
      if (dragging && (cell.x !== start.x || cell.y !== start.y || cell.z !== start.z))
        dragged = true
      end = cell
      show()
    },
    pointerUp() {
      // Dragging from start to end also works.
      if (start && dragged) void finish()
    },
    cursor(pointer) {
      const cell = pointer ? placeTarget(pointer) : null
      return cell ? { box: unitBox(cell), face: null, color: PLACE_COLOR } : null
    },
    cancel() {
      const had = !!start
      start = null
      end = null
      host.setPreview(null)
      host.setHint(null)
      return had
    },
    confirm() {
      if (!start) return false
      void finish()
      return true
    },
    deactivate() {
      start = null
      end = null
      host.setPreview(null)
    }
  }
}
