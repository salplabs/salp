import { Show, omit } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { graphStyles as s } from './graph.styles'

export type GraphWireEmphasis = 'normal' | 'related' | 'muted'

export type GraphWireProps = Omit<
  JSX.PathSVGAttributes<SVGPathElement>,
  'd' | 'class' | 'onSelect'
> & {
  /** SVG path in world coordinates. */
  path: string
  color: string
  dashed?: boolean
  emphasis?: GraphWireEmphasis
  selected?: boolean
  /** Text at the label point, drawn with a canvas-colored halo. */
  label?: string
  labelX?: number
  labelY?: number
  /** Makes the wire selectable by pointer and keyboard. */
  onSelect?: () => void
  ariaLabel?: string
}

const WIDTH: Record<GraphWireEmphasis, number> = { normal: 2, related: 2.75, muted: 1.5 }
const OPACITY: Record<GraphWireEmphasis, number> = { normal: 0.85, related: 1, muted: 0.16 }

/** A connection between two pins. Width stays constant on screen at every zoom. */
export function GraphWire(props: GraphWireProps) {
  const rest = omit(
    props,
    'path',
    'color',
    'dashed',
    'emphasis',
    'selected',
    'label',
    'labelX',
    'labelY',
    'onSelect',
    'ariaLabel'
  )
  const emphasis = () => (props.selected ? 'related' : (props.emphasis ?? 'normal'))
  return (
    <g>
      <Show when={props.selected}>
        <path
          d={props.path}
          class={s.wire}
          stroke="color-mix(in srgb, var(--salp-accent) 30%, transparent)"
          stroke-width="8"
        />
      </Show>
      <path
        {...rest}
        d={props.path}
        class={s.wire}
        stroke={props.color}
        stroke-width={WIDTH[emphasis()]}
        opacity={OPACITY[emphasis()]}
        stroke-dasharray={props.selected ? '8 6' : props.dashed ? '5 4' : undefined}
        style={
          props.selected ? { animation: 'salp-graph-wire-flow 600ms linear infinite' } : undefined
        }
      />
      <Show when={props.onSelect}>
        <path
          d={props.path}
          class={s.wireHit}
          stroke-width="14"
          role="button"
          tabindex="0"
          aria-label={props.ariaLabel ?? 'Select connection'}
          aria-pressed={props.selected ? 'true' : 'false'}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => {
            event.stopPropagation()
            props.onSelect?.()
          }}
          onKeyDown={event => {
            if (event.key !== 'Enter' && event.key !== ' ') return
            event.preventDefault()
            event.stopPropagation()
            props.onSelect?.()
          }}
        />
      </Show>
      <Show when={props.label && props.labelX !== undefined}>
        <text
          x={props.labelX}
          y={props.labelY}
          text-anchor="middle"
          class={s.wireLabel}
          opacity={emphasis() === 'muted' ? 0.3 : 1}
          paint-order="stroke"
          stroke="var(--salp-surface)"
          stroke-width="4"
        >
          <title>{props.label}</title>
          {shortLabel(props.label!)}
        </text>
      </Show>
    </g>
  )
}

/** Long conditions fit between nodes; the full text is the label's tooltip. */
const LABEL_LIMIT = 28
function shortLabel(label: string): string {
  const text = label.replace(/\bquery\./g, 'q.').replace(/\bvariable\./g, 'v.')
  return text.length > LABEL_LIMIT ? `${text.slice(0, LABEL_LIMIT - 1)}…` : text
}

/** The wire that follows the pointer while a connection is being drawn. */
export function GraphWirePreview(props: { path: string; color: string }) {
  return (
    <path
      d={props.path}
      class={s.wire}
      stroke={props.color}
      stroke-width="2.25"
      stroke-dasharray="6 5"
      opacity="0.95"
    />
  )
}
