import { createMemo, For } from 'solid-js'
import {
  flowMinimapGeometry,
  flowMinimapPoint,
  flowViewportWorldRect,
  flowWorldPoint
} from '../../../app/features/flow/flowMinimap'
import type { FlowSnapshot, FlowCommands } from './contracts'

export function FlowMinimap(props: { state: FlowSnapshot; commands: FlowCommands }) {
  const size = () => ({
    width: Math.max(1, props.state.canvasWidth),
    height: Math.max(1, props.state.canvasHeight)
  })
  const geometry = createMemo(() =>
    flowMinimapGeometry(props.state.minimapItems, props.state.viewport, size(), {
      width: 168,
      height: 104
    })
  )
  const rectangle = () => {
    const world = flowViewportWorldRect(props.state.viewport, size())
    const a = flowMinimapPoint({ x: world.left, y: world.top }, geometry())
    const b = flowMinimapPoint({ x: world.right, y: world.bottom }, geometry())
    return { x: a.x, y: a.y, width: Math.max(1, b.x - a.x), height: Math.max(1, b.y - a.y) }
  }
  const navigate = (event: PointerEvent) => {
    const rect =
      event.currentTarget instanceof HTMLElement
        ? event.currentTarget.getBoundingClientRect()
        : null
    if (rect?.width && rect.height)
      props.commands.call(
        'navigateFromMinimap',
        flowWorldPoint(
          {
            x: ((event.clientX - rect.left) * 168) / rect.width,
            y: ((event.clientY - rect.top) * 104) / rect.height
          },
          geometry()
        )
      )
  }
  return (
    <button
      type="button"
      data-flow-overlay
      class="absolute right-2 bottom-8 z-10 hidden select-none rounded-lg border border-[var(--salp-border)] bg-[color-mix(in_srgb,var(--salp-surface)_88%,transparent)] p-1 opacity-75 shadow-lg backdrop-blur-md outline-none transition-opacity duration-[var(--salp-motion-fast)] hover:opacity-100 focus-visible:opacity-100 focus-visible:bg-[var(--salp-state-focus)] min-[1100px]:block"
      aria-label="Flow overview. Click or drag to navigate."
      onPointerDown={event => {
        event.preventDefault()
        event.stopPropagation()
        event.currentTarget.setPointerCapture?.(event.pointerId)
        navigate(event)
      }}
      onPointerMove={event => {
        event.stopPropagation()
        if (event.buttons) navigate(event)
      }}
      onKeyDown={event => {
        const directions: Record<string, [number, number]> = {
          ArrowLeft: [-1, 0],
          ArrowRight: [1, 0],
          ArrowUp: [0, -1],
          ArrowDown: [0, 1]
        }
        const delta = directions[event.key]
        if (!delta) return
        event.preventDefault()
        event.stopPropagation()
        const view = props.state.viewport
        props.commands.call('navigateFromMinimap', {
          x: (size().width / 2 - view.x + delta[0] * size().width * 0.1) / view.scale,
          y: (size().height / 2 - view.y + delta[1] * size().height * 0.1) / view.scale
        })
      }}
    >
      <svg
        viewBox="0 0 168 104"
        class="h-[104px] w-[168px] rounded-md bg-[var(--salp-graph-canvas)]"
        aria-hidden="true"
      >
        <For each={props.state.minimapItems} keyed={item => item.id}>
          {item => (
            <rect
              x={flowMinimapPoint(item(), geometry()).x}
              y={flowMinimapPoint(item(), geometry()).y}
              width={Math.max(2, item().width * geometry().scale)}
              height={Math.max(1, item().height * geometry().scale)}
              fill={item().color}
              opacity={item().kind === 'group' ? 0.15 : 0.75}
              stroke={item().selected ? 'var(--salp-text)' : 'none'}
              stroke-width="2"
            />
          )}
        </For>
        <rect
          {...rectangle()}
          fill="var(--salp-accent)"
          fill-opacity=".1"
          stroke="var(--salp-accent)"
          stroke-width="1.5"
        />
      </svg>
    </button>
  )
}
