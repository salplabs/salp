import { shapeCells, type ShapeKind } from '../engine/shapes'
import { boxFromCorners, boxSize, type Axis, type Box, type Cell } from '../engine/studioTypes'
import { rayPlaneCell } from '../engine/voxelRaycast'
import {
  PLACE_COLOR,
  placeTarget,
  unitBox,
  type StudioTool,
  type ToolHost,
  type ToolPointer
} from './toolTypes'
import {
  beginShapeBase,
  beginShapeHeight,
  resetShapeTool,
  shapeToolIsActive,
  type ShapeToolPhase
} from './shapeToolState'

const SHAPE_LABELS: Record<ShapeKind, string> = {
  box: 'Box',
  walls: 'Walls',
  sphere: 'Sphere',
  cylinder: 'Cylinder',
  pyramid: 'Pyramid',
  dome: 'Dome'
}

/**
 * Drag out a footprint, release, move to set the height, click to build.
 * The footprint lies on the clicked face (or the working plane), so the same
 * gesture builds floors, walls and works in Top/Front/Side views.
 */
export function createShapeTool(host: ToolHost): StudioTool {
  let phase: ShapeToolPhase = 'idle'
  let axis: Axis = 'y'
  let start: Cell | null = null
  let corner: Cell | null = null
  let extent = 1

  /** Footprint lies on the clicked face, or on the working plane in empty space. */
  function chooseAxis(pointer: ToolPointer): Axis {
    const face = pointer.hit?.face
    if (!face) return pointer.planeAxis
    return face === 'west' || face === 'east' ? 'x' : face === 'up' || face === 'down' ? 'y' : 'z'
  }

  function box(): Box | null {
    if (!start || !corner) return null
    const far = { ...corner }
    // Grow toward the camera side of the footprint plane.
    far[axis] = start[axis] + (extent > 0 ? extent - 1 : extent + 1)
    return boxFromCorners(start, far)
  }

  function preview() {
    const current = box()
    if (!current) return
    const options = host.options().shape
    try {
      const cells = shapeCells(options.kind, current, options).filter(cell => host.canEdit(cell))
      host.setPreview({ cells, block: host.activeBlock(), bounds: current })
      const size = boxSize(current)
      host.setHint(
        phase === 'base'
          ? `${SHAPE_LABELS[options.kind]} ${size.x} × ${size.y} × ${size.z} · release to set height`
          : `${SHAPE_LABELS[options.kind]} ${size.x} × ${size.y} × ${size.z} · ${cells.length.toLocaleString()} blocks · click or Enter to build · Esc cancels`
      )
    } catch (cause) {
      host.setPreview({ cells: [], block: null, bounds: current })
      host.setHint(cause instanceof Error ? cause.message : String(cause))
    }
  }

  function footprintCell(pointer: ToolPointer): Cell | null {
    if (!start) return null
    // Intersect the plane through the start cell; fall back to the surface target.
    const value = pointer.ray.direction[axis] < 0 ? start[axis] : start[axis] + 1
    const hit = rayPlaneCell(pointer.ray, axis, value)
    if (hit) {
      const cell = { ...hit.cell }
      cell[axis] = start[axis]
      return cell
    }
    return placeTarget(pointer)
  }

  function reset() {
    phase = resetShapeTool(phase)
    start = null
    corner = null
    extent = 1
    host.setPreview(null)
    host.setHint(null)
  }

  async function build() {
    const current = box()
    const options = host.options().shape
    const block = host.activeBlock()
    reset()
    if (!current) return
    if (!block) {
      host.notify('Choose a block first.', 'error')
      return
    }
    try {
      const cells = shapeCells(options.kind, current, options).filter(cell => host.canEdit(cell))
      await host.commit(
        cells.map(cell => ({ ...cell, block })),
        SHAPE_LABELS[options.kind]
      )
    } catch (cause) {
      host.notify(cause instanceof Error ? cause.message : String(cause), 'error')
    }
  }

  return {
    id: 'shape',
    pointerDown(pointer) {
      if (phase === 'height') {
        void build()
        return
      }
      const cell = placeTarget(pointer)
      if (!cell) return
      axis = chooseAxis(pointer)
      start = cell
      corner = cell
      // Build away from the surface that was clicked.
      extent = pointer.hit && pointer.ray.direction[axis] > 0 ? -1 : 1
      phase = beginShapeBase(phase)
      preview()
    },
    pointerMove(pointer) {
      if (phase === 'base') {
        const cell = footprintCell(pointer)
        if (!cell) return
        if (pointer.shift && start) {
          // Shift keeps the footprint square.
          const axes = (['x', 'y', 'z'] as const).filter(entry => entry !== axis)
          const span = Math.max(...axes.map(entry => Math.abs(cell[entry] - start![entry])))
          for (const entry of axes)
            cell[entry] = start[entry] + Math.sign(cell[entry] - start[entry] || 1) * span
        }
        corner = cell
        preview()
      } else if (phase === 'height' && start && corner) {
        const anchor = { x: corner.x + 0.5, y: corner.y + 0.5, z: corner.z + 0.5 }
        anchor[axis] = start[axis] + 0.5
        const parameter = host.rayAxis(pointer.ray, anchor, axis)
        if (parameter === null) return
        const next = Math.round(parameter)
        extent = next >= 0 ? Math.max(1, next + 1) : Math.min(-1, next - 1)
        preview()
      }
    },
    pointerUp() {
      if (phase !== 'base') return
      phase = beginShapeHeight(phase)
      preview()
    },
    cursor(pointer) {
      if (phase !== 'idle' || !pointer) return null
      const cell = placeTarget(pointer)
      return cell ? { box: unitBox(cell), face: null, color: PLACE_COLOR } : null
    },
    keyDown(event) {
      if (phase !== 'height') return false
      if (event.key === 'ArrowUp' || event.key === 'PageUp') {
        extent = extent >= 0 ? extent + 1 : extent + 1 === 0 ? 1 : extent + 1
        preview()
        return true
      }
      if (event.key === 'ArrowDown' || event.key === 'PageDown') {
        extent = extent > 1 ? extent - 1 : extent === 1 ? -1 : extent - 1
        preview()
        return true
      }
      return false
    },
    confirm() {
      if (phase === 'idle') return false
      void build()
      return true
    },
    cancel() {
      const had = shapeToolIsActive(phase)
      reset()
      return had
    },
    deactivate: reset
  }
}
