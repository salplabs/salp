import { createEffect, createSignal, omit, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { graphStyles as s } from './graph.styles'
import { classes } from '../classes'

export type GraphViewport = { x: number; y: number; scale: number }
/** Semantic zoom: full cards, titles only, or landmarks. */
export type GraphTier = 'detail' | 'overview' | 'far'

export function graphTier(scale: number): GraphTier {
  return scale < 0.3 ? 'far' : scale < 0.6 ? 'overview' : 'detail'
}

export type GraphCanvasProps = Omit<
  JSX.HTMLAttributes<HTMLElement>,
  'children' | 'class' | 'style' | 'ref'
> & {
  viewport: GraphViewport
  ariaLabel: string
  /** World-space cards, frames and pins, positioned in world pixels. */
  children?: JSX.Element
  /** SVG content in world coordinates, drawn below the cards. */
  wires?: JSX.Element
  /** Screen-space chrome such as toolbars, hints and the minimap. */
  overlay?: JSX.Element
  /** World size of one grid cell; every fifth line is emphasized. */
  grid?: number
  tier?: GraphTier
  class?: string
  ref?: (element: HTMLElement) => void
}

/** How long zoom must rest before cards are laid out again at the new scale. */
const ZOOM_SETTLE_MS = 140

/**
 * Pan and zoom surface for node graphs. Panning only moves one transformed
 * layer. Zoom lays cards out with CSS zoom so text stays crisp, but only once
 * a zoom gesture rests; while it runs, a transform scales the last layout.
 */
export function GraphCanvas(props: GraphCanvasProps) {
  const rest = omit(
    props,
    'viewport',
    'ariaLabel',
    'children',
    'wires',
    'overlay',
    'grid',
    'tier',
    'class',
    'ref'
  )
  const [layoutScale, setLayoutScale] = createSignal(untrack(() => props.viewport.scale))
  createEffect(
    () => props.viewport.scale,
    scale => {
      if (scale === untrack(layoutScale)) return
      const timer = setTimeout(() => setLayoutScale(scale), ZOOM_SETTLE_MS)
      return () => clearTimeout(timer)
    }
  )
  const gestureScale = () => {
    const ratio = props.viewport.scale / layoutScale()
    return Math.abs(ratio - 1) < 1e-6 ? undefined : `scale(${ratio})`
  }
  const background = () => {
    const { x, y, scale } = props.viewport
    const cell = (props.grid ?? 20) * scale
    const minor = cell < 8 ? cell * 5 : cell
    const major = minor * 5
    // Plain properties, not inherited custom properties, so panning restyles only this element.
    return {
      'background-image': `radial-gradient(circle at 1px 1px, var(--salp-graph-grid) 1px, transparent 1.25px), linear-gradient(to right, var(--salp-graph-grid-major) 1px, transparent 1px), linear-gradient(to bottom, var(--salp-graph-grid-major) 1px, transparent 1px)`,
      'background-size': `${minor}px ${minor}px, ${major}px ${major}px, ${major}px ${major}px`,
      'background-position': `${x}px ${y}px, ${x}px ${y}px, ${x}px ${y}px`
    }
  }
  return (
    <main
      {...rest}
      ref={element => props.ref?.(element)}
      aria-label={props.ariaLabel}
      class={classes(s.canvas, props.class)}
      data-tier={props.tier ?? graphTier(props.viewport.scale)}
      style={background()}
    >
      <svg class={s.wires} role="group" aria-label="Connections">
        <g
          transform={`translate(${props.viewport.x} ${props.viewport.y}) scale(${props.viewport.scale})`}
        >
          {props.wires}
        </g>
      </svg>
      <div
        class={s.world}
        style={{ transform: `translate(${props.viewport.x}px, ${props.viewport.y}px)` }}
      >
        <div
          class="absolute top-0 left-0 origin-top-left"
          style={{
            zoom: layoutScale(),
            '--graph-scale': String(layoutScale()),
            transform: gestureScale()
          }}
        >
          {props.children}
        </div>
      </div>
      {props.overlay}
    </main>
  )
}
