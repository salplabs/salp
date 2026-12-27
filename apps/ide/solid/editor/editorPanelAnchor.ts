import type { EditorView } from '@codemirror/view'
import type { JSX } from '@solidjs/web'

const GUTTER = 8
const PANEL_GAP = 4
/** Approximate first-paint height before the panel measures itself. */
const FALLBACK_HEIGHT = 220
const MAX_WIDTH = 36 * 16

type EditorPanelAnchorBox = {
  left: number
  top: number
  width: number
  maxHeight: number
  placement: 'below' | 'above'
}

/** Place a cursor-local panel beside `anchor` inside `host`, flipping above when needed. */
export function editorPanelAnchorBox(
  view: EditorView,
  anchor: number,
  host: HTMLElement,
  panelHeight = FALLBACK_HEIGHT,
  offset?: { dx: number; dy: number }
): EditorPanelAnchorBox | null {
  let coords: { left: number; right: number; top: number; bottom: number } | null
  try {
    coords = view.coordsAtPos(Math.max(0, Math.min(anchor, view.state.doc.length)))
  } catch {
    // jsdom and detached editors cannot measure caret boxes.
    return null
  }
  if (!coords) return null
  if (offset) {
    // Open at the pointer: a zero-height caret box at the pointer, shifted with the anchored position.
    const x = coords.left + offset.dx
    const y = coords.bottom + offset.dy
    coords = { left: x, right: x, top: y, bottom: y }
  }
  const box = host.getBoundingClientRect()
  if (box.width <= 0 || box.height <= 0) return null
  const width = Math.min(MAX_WIDTH, Math.max(16 * 16, box.width - GUTTER * 2))
  const left = Math.max(GUTTER, Math.min(coords.left - box.left, box.width - width - GUTTER))
  const below = coords.bottom - box.top + PANEL_GAP
  const above = coords.top - box.top - PANEL_GAP
  const roomBelow = box.height - below - GUTTER
  const roomAbove = above - GUTTER
  const preferBelow = roomBelow >= Math.min(panelHeight, roomAbove) || roomBelow >= roomAbove
  if (preferBelow) {
    return {
      left,
      top: Math.max(GUTTER, Math.min(below, box.height - GUTTER)),
      width,
      maxHeight: Math.max(96, roomBelow),
      placement: 'below'
    }
  }
  const height = Math.min(panelHeight, Math.max(96, roomAbove))
  return {
    left,
    top: Math.max(GUTTER, above - height),
    width,
    maxHeight: height,
    placement: 'above'
  }
}

export function editorPanelAnchorStyle(box: EditorPanelAnchorBox): JSX.CSSProperties {
  return {
    left: `${box.left}px`,
    top: `${box.top}px`,
    width: `${box.width}px`,
    'max-height': `${box.maxHeight}px`
  }
}
