import { createEffect, createMemo, createSignal, For, onSettled, Show, untrack } from 'solid-js'
import { Icon, type Tone } from '../primitives'
import { ToolbarButton } from '../toolbar'
import { ViewportBar } from './viewport-overlay'
import { classes } from '../classes'

export type NodeMapNode = {
  id: string
  label: string
  detail?: string
  icon?: string
  tone?: Tone
  badge?: string
}
export type NodeMapEdge = { id: string; from: string; to: string; label?: string; tone?: Tone }
export type NodeMapProps = {
  nodes: readonly NodeMapNode[]
  edges: readonly NodeMapEdge[]
  selected?: string | null
  onSelect?(id: string): void
  onOpen?(id: string): void
  ariaLabel: string
  emptyText?: string
  class?: string
}
type Placed = NodeMapNode & { x: number; y: number; depth: number }

const WIDTH = 176,
  HEIGHT = 54,
  GAP_X = 72,
  GAP_Y = 22,
  PAD = 32
const STROKE: Record<string, string> = {
  primary: 'var(--salp-accent)',
  danger: 'var(--salp-danger)',
  warning: 'var(--salp-warning)',
  success: 'var(--salp-success)',
  info: 'var(--salp-info)',
  default: 'var(--salp-text-dimmed)'
}
const RING: Record<string, string> = {
  primary: 'border-[var(--salp-accent)]/50',
  danger: 'border-dashed border-[var(--salp-danger)]/70',
  warning: 'border-[var(--salp-warning)]/60',
  success: 'border-[var(--salp-success)]/50',
  info: 'border-[var(--salp-info)]/50',
  default: 'border-[var(--salp-border)]'
}

/** Layered left-to-right layout: each node sits one column after its nearest root. */
export function layoutNodeMap(
  nodes: readonly NodeMapNode[],
  edges: readonly NodeMapEdge[]
): Placed[] {
  const ids = new Set(nodes.map(node => node.id))
  const outgoing = new Map<string, string[]>(),
    incoming = new Map<string, number>()
  for (const edge of edges) {
    if (!ids.has(edge.from) || !ids.has(edge.to)) continue
    outgoing.set(edge.from, [...(outgoing.get(edge.from) ?? []), edge.to])
    if (edge.from !== edge.to) incoming.set(edge.to, (incoming.get(edge.to) ?? 0) + 1)
  }
  const depth = new Map<string, number>(),
    order: string[] = []
  const visit = (roots: string[]) => {
    const queue = roots.filter(id => !depth.has(id))
    for (const id of queue) depth.set(id, 0)
    for (let index = 0; index < queue.length; index++) {
      const id = queue[index]!
      order.push(id)
      for (const next of outgoing.get(id) ?? []) {
        if (depth.has(next)) continue
        depth.set(next, depth.get(id)! + 1)
        queue.push(next)
      }
    }
  }
  visit(nodes.filter((node, index) => index === 0 || !incoming.get(node.id)).map(node => node.id))
  for (const node of nodes) if (!depth.has(node.id)) visit([node.id])
  const rows = new Map<number, number>()
  const byId = new Map(nodes.map(node => [node.id, node]))
  return order.map(id => {
    const column = depth.get(id)!,
      row = rows.get(column) ?? 0
    rows.set(column, row + 1)
    return {
      ...byId.get(id)!,
      depth: column,
      x: PAD + column * (WIDTH + GAP_X),
      y: PAD + row * (HEIGHT + GAP_Y)
    }
  })
}

function edgePath(from: Placed, to: Placed): string {
  if (from.id === to.id) {
    const x = from.x + WIDTH - 24,
      y = from.y
    return `M ${x} ${y} C ${x} ${y - 34}, ${x + 40} ${y - 34}, ${x + 40} ${y + 10} S ${x + 24} ${y + HEIGHT / 2}, ${from.x + WIDTH} ${y + HEIGHT / 2}`
  }
  const sx = from.x + WIDTH,
    sy = from.y + HEIGHT / 2,
    tx = to.x,
    ty = to.y + HEIGHT / 2
  if (tx > sx) {
    const bend = Math.max(32, (tx - sx) / 2)
    return `M ${sx} ${sy} C ${sx + bend} ${sy}, ${tx - bend} ${ty}, ${tx} ${ty}`
  }
  // Back edges loop below both nodes so they never cross node bodies.
  const below = Math.max(from.y, to.y) + HEIGHT + GAP_Y / 2 + 8
  return `M ${sx} ${sy} C ${sx + 60} ${sy}, ${sx + 60} ${below}, ${sx} ${below} L ${tx} ${below} C ${tx - 60} ${below}, ${tx - 60} ${ty}, ${tx} ${ty}`
}

/** A pannable, zoomable map of linked items, such as scenes and the choices between them. */
export function NodeMap(props: NodeMapProps) {
  const placed = createMemo(() => layoutNodeMap(props.nodes, props.edges))
  const byId = createMemo(() => new Map(placed().map(node => [node.id, node])))
  const bounds = createMemo(() => ({
    width: Math.max(...placed().map(node => node.x + WIDTH), 0) + PAD + 48,
    height: Math.max(...placed().map(node => node.y + HEIGHT), 0) + PAD + GAP_Y + 24
  }))
  const [view, setView] = createSignal({ x: 0, y: 0, scale: 1 })
  let viewport: HTMLDivElement | undefined
  const fit = () => {
    if (!viewport) return
    const rect = viewport.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    const scale = Math.max(
      0.35,
      Math.min(1.1, rect.width / bounds().width, rect.height / bounds().height)
    )
    setView({
      scale,
      x: (rect.width - bounds().width * scale) / 2,
      y: Math.max(0, (rect.height - bounds().height * scale) / 2)
    })
  }
  const zoom = (factor: number, originX?: number, originY?: number) => {
    const rect = viewport?.getBoundingClientRect()
    const current = view(),
      scale = Math.max(0.25, Math.min(2.5, current.scale * factor))
    const ox = originX ?? (rect ? rect.width / 2 : 0),
      oy = originY ?? (rect ? rect.height / 2 : 0)
    setView({
      scale,
      x: ox - (ox - current.x) * (scale / current.scale),
      y: oy - (oy - current.y) * (scale / current.scale)
    })
  }
  onSettled(() => {
    fit()
    if (!viewport || typeof ResizeObserver === 'undefined') return
    let first = true
    const observer = new ResizeObserver(() => {
      if (first) {
        first = false
        return
      }
      fit()
    })
    observer.observe(viewport)
    return () => observer.disconnect()
  })
  createEffect(
    () => placed().length,
    () => {
      queueMicrotask(() => untrack(fit))
    },
    { defer: true }
  )
  // Bring the selected node into view when it changes from outside the map.
  createEffect(
    () => props.selected,
    id =>
      untrack(() => {
        const node = id ? byId().get(id) : undefined,
          rect = viewport?.getBoundingClientRect()
        if (!node || !rect) return
        const current = view(),
          left = current.x + node.x * current.scale,
          top = current.y + node.y * current.scale
        if (
          left >= 0 &&
          top >= 0 &&
          left + WIDTH * current.scale <= rect.width &&
          top + HEIGHT * current.scale <= rect.height
        )
          return
        setView({
          ...current,
          x: rect.width / 2 - (node.x + WIDTH / 2) * current.scale,
          y: rect.height / 2 - (node.y + HEIGHT / 2) * current.scale
        })
      }),
    { defer: true }
  )
  let panning = false
  const pan = (event: PointerEvent) => {
    if (panning) return
    if (event.button !== 0 && event.button !== 1) return
    if ((event.target as Element).closest('button')) return
    const start = { x: event.clientX, y: event.clientY, view: view() }
    const target = event.currentTarget as HTMLElement
    target.setPointerCapture(event.pointerId)
    panning = true
    const move = (next: PointerEvent) => {
      if (next.pointerId !== event.pointerId) return
      setView({
        ...start.view,
        x: start.view.x + next.clientX - start.x,
        y: start.view.y + next.clientY - start.y
      })
    }
    const end = (next: PointerEvent) => {
      if (next.pointerId !== event.pointerId) return
      panning = false
      target.removeEventListener('lostpointercapture', end)
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', end)
      target.removeEventListener('pointercancel', end)
    }
    target.addEventListener('lostpointercapture', end)
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', end)
    target.addEventListener('pointercancel', end)
  }
  return (
    <div
      ref={element => {
        viewport = element
      }}
      role="group"
      aria-label={props.ariaLabel}
      data-slot="node-map"
      class={`relative min-h-0 touch-none select-none overflow-hidden bg-[radial-gradient(circle,var(--salp-border)_1px,transparent_1px)] [background-size:18px_18px] cursor-grab active:cursor-grabbing ${props.class ?? ''}`}
      onPointerDown={pan}
      onWheel={event => {
        event.preventDefault()
        const rect = viewport!.getBoundingClientRect()
        if (event.ctrlKey || event.metaKey)
          zoom(Math.exp(-event.deltaY * 0.01), event.clientX - rect.left, event.clientY - rect.top)
        else
          setView(current => ({
            ...current,
            x: current.x - event.deltaX,
            y: current.y - event.deltaY
          }))
      }}
    >
      <Show
        when={placed().length}
        fallback={
          <p class="absolute inset-0 flex items-center justify-center text-xs text-[var(--salp-text-muted)]">
            {props.emptyText ?? 'Nothing to show yet.'}
          </p>
        }
      >
        <div
          class="absolute left-0 top-0 origin-top-left"
          style={{
            transform: `translate(${view().x}px, ${view().y}px) scale(${view().scale})`,
            width: `${bounds().width}px`,
            height: `${bounds().height}px`
          }}
        >
          <svg
            class="pointer-events-none absolute inset-0 overflow-visible"
            width={bounds().width}
            height={bounds().height}
            aria-hidden="true"
          >
            <defs>
              <For each={Object.entries(STROKE)}>
                {([tone, color]) => (
                  <marker
                    id={`node-map-arrow-${tone}`}
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="7"
                    markerHeight="7"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 8 4 L 0 8 z" fill={color} />
                  </marker>
                )}
              </For>
            </defs>
            <For each={props.edges}>
              {edge => (
                <Show when={byId().get(edge.from) && byId().get(edge.to)}>
                  {(() => {
                    const from = () => byId().get(edge.from)!,
                      to = () => byId().get(edge.to)!
                    const tone = () =>
                      props.selected && (edge.from === props.selected || edge.to === props.selected)
                        ? (edge.tone ?? 'primary')
                        : (edge.tone ?? 'default')
                    return (
                      <g>
                        <path
                          d={edgePath(from(), to())}
                          fill="none"
                          stroke={STROKE[tone()]}
                          stroke-width={tone() === 'default' ? 1.25 : 1.75}
                          stroke-dasharray={edge.tone === 'danger' ? '4 3' : undefined}
                          marker-end={`url(#node-map-arrow-${tone()})`}
                          opacity={tone() === 'default' ? 0.7 : 1}
                        />
                        <Show when={edge.label && to().x > from().x + WIDTH}>
                          <text
                            x={(from().x + WIDTH + to().x) / 2}
                            y={(from().y + to().y) / 2 + HEIGHT / 2 - 5}
                            text-anchor="middle"
                            class="fill-[var(--salp-text-muted)] text-3xs"
                            paint-order="stroke"
                            stroke="var(--salp-surface)"
                            stroke-width="3"
                          >
                            {edge.label!.length > 18 ? `${edge.label!.slice(0, 17)}…` : edge.label}
                          </text>
                        </Show>
                      </g>
                    )
                  })()}
                </Show>
              )}
            </For>
          </svg>
          <For each={placed()} keyed={node => node.id}>
            {node => (
              <button
                type="button"
                aria-pressed={props.selected === node().id ? 'true' : 'false'}
                class={classes(
                  'absolute flex flex-col justify-center gap-0.5 rounded-lg border bg-[var(--salp-surface-elevated)] px-2.5 text-start shadow-sm outline-none transition-[border-color,box-shadow] focus-visible:ring-2 focus-visible:ring-[var(--salp-accent)]/50',
                  props.selected === node().id
                    ? 'border-[var(--salp-accent)] ring-2 ring-[var(--salp-accent)]/25'
                    : `${RING[node().tone ?? 'default']} hover:border-[var(--salp-border-accented)]`
                )}
                style={{
                  left: `${node().x}px`,
                  top: `${node().y}px`,
                  width: `${WIDTH}px`,
                  height: `${HEIGHT}px`
                }}
                onClick={() => props.onSelect?.(node().id)}
                onDblClick={() => props.onOpen?.(node().id)}
              >
                <span class="flex min-w-0 items-center gap-1.5">
                  <Show when={node().icon}>
                    <Icon
                      name={node().icon!}
                      size="xs"
                      class={
                        node().tone === 'danger'
                          ? 'text-[var(--salp-danger)]'
                          : 'text-[var(--salp-accent)]'
                      }
                    />
                  </Show>
                  <span class="min-w-0 flex-1 truncate text-xs font-semibold text-[var(--salp-text-highlighted)]">
                    {node().label}
                  </span>
                  <Show when={node().badge}>
                    <span class="shrink-0 rounded bg-[var(--salp-surface-muted)] px-1 font-mono text-4xs text-[var(--salp-text-muted)]">
                      {node().badge}
                    </span>
                  </Show>
                </span>
                <Show when={node().detail}>
                  <span class="truncate text-3xs text-[var(--salp-text-muted)]">
                    {node().detail}
                  </span>
                </Show>
              </button>
            )}
          </For>
        </div>
      </Show>
      <div class="absolute bottom-2 right-2">
        <ViewportBar ariaLabel="Map view">
          <ToolbarButton label="Zoom out" icon="zoom-out" size="xs" onClick={() => zoom(1 / 1.2)} />
          <ToolbarButton label="Zoom in" icon="zoom-in" size="xs" onClick={() => zoom(1.2)} />
          <ToolbarButton label="Fit to view" icon="maximize" size="xs" onClick={fit} />
        </ViewportBar>
      </div>
    </div>
  )
}
