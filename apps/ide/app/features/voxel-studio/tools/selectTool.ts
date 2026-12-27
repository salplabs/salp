import { floodCells } from '../engine/shapes'
import {
  boundsOfCells,
  boxFromCorners,
  FACE_NORMALS,
  isAirBlock,
  sameBlock,
  type Box,
  type Cell,
  type Face
} from '../engine/studioTypes'
import {
  SELECT_COLOR,
  surfaceTarget,
  unitBox,
  type StudioTool,
  type ToolHost,
  type ToolPointer
} from './toolTypes'

const MAGIC_LIMIT = 65_536

/**
 * Box selection. Drag across blocks or empty space to span a region, drag a
 * face handle to resize it, Shift+click to extend, double-click to select a
 * connected structure of one material.
 */
export function createSelectTool(host: ToolHost): StudioTool {
  let start: Cell | null = null
  let resize: { face: Face; point: Cell; box: Box } | null = null

  function resizeTo(pointer: ToolPointer) {
    if (!resize) return
    const normal = FACE_NORMALS[resize.face]
    const axis = normal.x ? 'x' : normal.y ? 'y' : 'z'
    const parameter = host.rayAxis(pointer.ray, resize.point, axis)
    if (parameter === null) return
    const plane = Math.round(resize.point[axis] + parameter)
    const box: Box = { min: { ...resize.box.min }, max: { ...resize.box.max } }
    if (normal[axis] > 0) box.max[axis] = Math.max(box.min[axis], plane - 1)
    else box.min[axis] = Math.min(box.max[axis], plane)
    host.setSelection(box)
  }

  function magicSelect(cell: Cell) {
    const material = host.blockAt(cell)
    if (isAirBlock(material)) return
    const { cells, truncated } = floodCells(
      cell,
      next => host.canEdit(next) && sameBlock(host.blockAt(next), material),
      { limit: MAGIC_LIMIT }
    )
    const box = boundsOfCells(cells)
    if (box) host.setSelection(box)
    if (truncated)
      host.notify(
        'The connected material is very large; the selection covers the part found so far.'
      )
  }

  return {
    id: 'select',
    pointerDown(pointer) {
      const handle = host.handleAt(pointer.clientX, pointer.clientY)
      const selection = host.selection()
      if (handle && selection) {
        resize = { ...handle, box: selection }
        host.setActiveHandle(handle.face)
        return
      }
      const cell = surfaceTarget(pointer)
      if (!cell) {
        host.setSelection(null)
        return
      }
      if (pointer.clicks >= 2) {
        magicSelect(cell)
        return
      }
      if (pointer.shift && selection) {
        host.setSelection(boundsOfCells([selection.min, selection.max, cell]))
        return
      }
      start = cell
      host.setSelection(unitBox(cell))
    },
    pointerMove(pointer, dragging) {
      if (resize) {
        resizeTo(pointer)
        return
      }
      if (!dragging) {
        host.setActiveHandle(host.handleAt(pointer.clientX, pointer.clientY)?.face ?? null)
        return
      }
      if (!start) return
      const cell = surfaceTarget(pointer)
      if (!cell) return
      host.setSelection(boxFromCorners(start, cell))
    },
    pointerUp() {
      if (resize) host.setActiveHandle(null)
      resize = null
      start = null
    },
    cursor(pointer) {
      if (!pointer || resize || start) return null
      if (host.handleAt(pointer.clientX, pointer.clientY)) return null
      const cell = surfaceTarget(pointer)
      return cell
        ? { box: unitBox(cell), face: pointer.hit?.face ?? null, color: SELECT_COLOR }
        : null
    },
    keyDown(event) {
      const selection = host.selection()
      if (!selection || event.ctrlKey || event.metaKey) return false
      const step = event.shiftKey ? 8 : 1
      const delta: Cell | null =
        event.key === 'ArrowLeft'
          ? { x: -step, y: 0, z: 0 }
          : event.key === 'ArrowRight'
            ? { x: step, y: 0, z: 0 }
            : event.key === 'ArrowUp'
              ? { x: 0, y: 0, z: -step }
              : event.key === 'ArrowDown'
                ? { x: 0, y: 0, z: step }
                : event.key === 'PageUp'
                  ? { x: 0, y: step, z: 0 }
                  : event.key === 'PageDown'
                    ? { x: 0, y: -step, z: 0 }
                    : null
      if (!delta) return false
      host.setSelection({
        min: {
          x: selection.min.x + delta.x,
          y: selection.min.y + delta.y,
          z: selection.min.z + delta.z
        },
        max: {
          x: selection.max.x + delta.x,
          y: selection.max.y + delta.y,
          z: selection.max.z + delta.z
        }
      })
      return true
    },
    cancel() {
      if (!resize && !start) return false
      if (resize) host.setActiveHandle(null)
      resize = null
      start = null
      return true
    },
    deactivate() {
      resize = null
      start = null
      host.setActiveHandle(null)
    }
  }
}
