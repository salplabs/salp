import type { Extension } from '@codemirror/state'
import {
  closeHoverTooltips,
  getTooltip,
  showTooltip,
  ViewPlugin,
  type EditorView
} from '@codemirror/view'
import { salpTooltipSpace } from '@salpland/codemirror-lsp'

/**
 * Keep hover / lint / completion tooltips inside the editor bounds so
 * first-line diagnostics flip below instead of overflowing the tab chrome.
 */
export function editorTooltipSpace(): Extension {
  return salpTooltipSpace(view => {
    const rect = view.dom.getBoundingClientRect()
    return {
      top: rect.top,
      left: rect.left,
      bottom: rect.bottom,
      right: rect.right
    }
  })
}

type Point = { x: number; y: number }
type Rect = { left: number; top: number; right: number; bottom: number }

/** How long a hover stays open while the pointer rests between its text and its popover. */
export const hoverBridgeGrace = 300
/** CodeMirror's own slack around a hover tooltip's rectangle. */
const tooltipMargin = 4

/**
 * CodeMirror closes a hover tooltip on the first `mousemove` that is over
 * neither the hovered range nor the tooltip. The popover is aligned to the
 * range start, may be narrower than the range and is clamped into the editor,
 * so the path from the hovered text to it often crosses other text and it
 * closes before the pointer arrives. Moves inside the hull of the pointer's
 * last resting point and the popover are kept from CodeMirror; a pointer that
 * stops short closes the popover after {@link hoverBridgeGrace}.
 */
export function editorHoverBridge(): Extension {
  return ViewPlugin.fromClass(
    class {
      anchor: Point | null = null
      timer: ReturnType<typeof setTimeout> | undefined
      // Set while a context menu is open: it takes focus, and hovers wait until focus is back.
      menuOpen = false

      constructor(readonly view: EditorView) {
        view.dom.addEventListener('mousemove', this.mousemove, true)
        view.dom.addEventListener('contextmenu', this.contextmenu, true)
        view.dom.addEventListener('focusin', this.focusin)
        // Where no menu took focus, the next press brings hovers back.
        view.dom.addEventListener('pointerdown', this.focusin, true)
      }

      // A context menu takes over the spot; the hover would sit beside it, half covered.
      contextmenu = () => {
        clearTimeout(this.timer)
        this.anchor = null
        this.menuOpen = true
        // Leaving cancels CodeMirror's pending hover, which would otherwise open under the menu.
        this.view.dom.dispatchEvent(new MouseEvent('mouseleave'))
        if (activeHover(this.view)) this.view.dispatch({ effects: closeHoverTooltips })
      }

      focusin = () => {
        this.menuOpen = false
      }

      mousemove = (event: MouseEvent) => {
        if (this.menuOpen) {
          event.stopImmediatePropagation()
          return
        }
        const point = { x: event.clientX, y: event.clientY }
        const hover = event.buttons ? null : activeHover(this.view)
        if (hover && (inRect(hover.rect, point) || overRange(this.view, hover, point))) {
          this.anchor = point
          clearTimeout(this.timer)
        } else if (hover && this.anchor && inHull(this.anchor, hover.rect, point)) {
          event.stopImmediatePropagation()
          clearTimeout(this.timer)
          this.timer = setTimeout(
            () => this.view.dispatch({ effects: closeHoverTooltips }),
            hoverBridgeGrace
          )
        } else {
          // A hover opens where the pointer rests, so track it until one shows.
          this.anchor = hover ? null : point
          clearTimeout(this.timer)
        }
      }

      destroy() {
        clearTimeout(this.timer)
        this.view.dom.removeEventListener('mousemove', this.mousemove, true)
        this.view.dom.removeEventListener('contextmenu', this.contextmenu, true)
        this.view.dom.removeEventListener('focusin', this.focusin)
        this.view.dom.removeEventListener('pointerdown', this.focusin, true)
      }
    }
  )
}

/** The shown hover host (all hover tooltips share one) with its range and margin-padded rectangle. */
function activeHover(view: EditorView) {
  for (const tooltip of view.state.facet(showTooltip)) {
    if (!tooltip) continue
    const dom = getTooltip(view, tooltip)?.dom
    if (!dom?.classList.contains('cm-tooltip-hover')) continue
    const rect = dom.getBoundingClientRect()
    const editor = view.dom.getBoundingClientRect()
    // Hidden tooltips are parked far outside the editor.
    if (!rect.width || rect.bottom < editor.top || rect.top > editor.bottom) return null
    return {
      from: tooltip.pos,
      to: tooltip.end ?? tooltip.pos,
      rect: {
        left: rect.left - tooltipMargin,
        top: rect.top - tooltipMargin,
        right: rect.right + tooltipMargin,
        bottom: rect.bottom + tooltipMargin
      }
    }
  }
  return null
}

function overRange(view: EditorView, range: { from: number; to: number }, point: Point) {
  if (!inRect(view.scrollDOM.getBoundingClientRect(), point)) return false
  const pos = view.posAtCoords(point, false)
  return pos >= range.from && pos <= range.to
}

function inRect(rect: Rect, { x, y }: Point) {
  return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom
}

/** Whether `point` lies in the convex hull of `anchor` and `rect`: the rect or a triangle from `anchor` to one of its edges. */
function inHull(anchor: Point, rect: Rect, point: Point) {
  const corners = [
    { x: rect.left, y: rect.top },
    { x: rect.right, y: rect.top },
    { x: rect.right, y: rect.bottom },
    { x: rect.left, y: rect.bottom }
  ]
  return (
    inRect(rect, point) ||
    corners.some((corner, i) => inTriangle(point, anchor, corner, corners[(i + 1) % 4]!))
  )
}

function inTriangle(p: Point, a: Point, b: Point, c: Point) {
  const side = (u: Point, v: Point) => (v.x - u.x) * (p.y - u.y) - (v.y - u.y) * (p.x - u.x)
  const ab = side(a, b)
  const bc = side(b, c)
  const ca = side(c, a)
  return (ab >= 0 && bc >= 0 && ca >= 0) || (ab <= 0 && bc <= 0 && ca <= 0)
}
