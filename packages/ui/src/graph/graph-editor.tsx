import { createMemo, createSignal, For, Show, untrack } from 'solid-js'
import type { JSX } from '@solidjs/web'
import { GraphCanvas, type GraphViewport } from './graph-canvas'
import { GraphWire, GraphWirePreview } from './graph-wire'

export type GraphEditorNode = { id: string; x: number; y: number; width: number; height: number }

export type GraphEditorEdge = {
  id: string
  from: string
  to: string
  label?: string
  color?: string
  dashed?: boolean
  emphasis?: 'normal' | 'related' | 'muted'
}

export type GraphEditorProps = {
  ariaLabel: string
  nodes: readonly GraphEditorNode[]
  edges: readonly GraphEditorEdge[]
  renderNode: (node: GraphEditorNode, state: { selected: boolean }) => JSX.Element
  /** The selected node or edge id. */
  selected?: string | null
  onSelect?: (id: string | null) => void
  /** A node was dragged to a new world position. */
  onMove?: (id: string, x: number, y: number) => void
  /** Shift-drag from one node onto another. */
  onConnect?: (from: string, to: string) => void
  /** Delete or Backspace on the selection. */
  onDelete?: (id: string) => void
  /** Screen-space chrome over the canvas. */
  overlay?: JSX.Element
  class?: string
}

/** A viewport that shows every node, with a margin, in a `width`×`height` view. */
export function fitGraphViewport(
  nodes: readonly GraphEditorNode[],
  width: number,
  height: number,
  margin = 48
): GraphViewport {
  if (!nodes.length || width <= 0 || height <= 0) return { x: margin, y: margin, scale: 1 }
  const left = Math.min(...nodes.map(node => node.x))
  const top = Math.min(...nodes.map(node => node.y))
  const right = Math.max(...nodes.map(node => node.x + node.width))
  const bottom = Math.max(...nodes.map(node => node.y + node.height))
  const scale = Math.min(
    1.25,
    Math.max(
      0.2,
      Math.min(
        (width - margin * 2) / (right - left || 1),
        (height - margin * 2) / (bottom - top || 1)
      )
    )
  )
  return {
    x: (width - (right - left) * scale) / 2 - left * scale,
    y: (height - (bottom - top) * scale) / 2 - top * scale,
    scale
  }
}

/** Where the segment from a box's center toward `toward` leaves the box. */
function boxExit(node: GraphEditorNode, toward: { x: number; y: number }) {
  const cx = node.x + node.width / 2
  const cy = node.y + node.height / 2
  const dx = toward.x - cx
  const dy = toward.y - cy
  if (!dx && !dy) return { x: cx, y: cy }
  const scale = Math.min(
    dx ? node.width / 2 / Math.abs(dx) : Infinity,
    dy ? node.height / 2 / Math.abs(dy) : Infinity
  )
  return { x: cx + dx * scale, y: cy + dy * scale }
}

/**
 * A directed edge between two boxes: a straight line between their borders,
 * bowed to one side when `bend` is set (a pair of opposite edges), with an
 * arrowhead at the target; a loop above the box when both ends are the same.
 */
export function graphEdgePath(
  from: GraphEditorNode,
  to: GraphEditorNode,
  bend = 0
): { path: string; labelX: number; labelY: number } {
  if (from.id === to.id) {
    const x = from.x + from.width * 0.7
    const y = from.y
    const height = 40 + bend
    return {
      path: `M ${x - 12} ${y} C ${x - 24} ${y - height}, ${x + 24} ${y - height}, ${x + 12} ${y} l -6 -2 m 6 2 l -1 -6`,
      labelX: x,
      labelY: y - height * 0.75 - 4
    }
  }
  const fromCenter = { x: from.x + from.width / 2, y: from.y + from.height / 2 }
  const toCenter = { x: to.x + to.width / 2, y: to.y + to.height / 2 }
  const dx = toCenter.x - fromCenter.x
  const dy = toCenter.y - fromCenter.y
  const length = Math.hypot(dx, dy) || 1
  const normal = { x: -dy / length, y: dx / length }
  const control = {
    x: (fromCenter.x + toCenter.x) / 2 + normal.x * bend,
    y: (fromCenter.y + toCenter.y) / 2 + normal.y * bend
  }
  const start = boxExit(from, control)
  const end = boxExit(to, control)
  const ax = end.x - control.x
  const ay = end.y - control.y
  const al = Math.hypot(ax, ay) || 1
  const ux = ax / al
  const uy = ay / al
  const arrow = 7
  const left = {
    x: end.x - ux * arrow - uy * arrow * 0.6,
    y: end.y - uy * arrow + ux * arrow * 0.6
  }
  const right = {
    x: end.x - ux * arrow + uy * arrow * 0.6,
    y: end.y - uy * arrow - ux * arrow * 0.6
  }
  // Vertical wires separate horizontally, but long conditions still need their own rows.
  const gap = Math.abs(dy) - (from.height + to.height) / 2
  const labelOffset =
    Math.abs(dx) < Math.abs(dy) && bend >= 48
      ? Math.sign(dx || dy) * Math.min(bend * 0.4, Math.max(0, gap / 2 - 16))
      : 0
  return {
    path: `M ${start.x} ${start.y} Q ${control.x} ${control.y} ${end.x} ${end.y} M ${left.x} ${left.y} L ${end.x} ${end.y} L ${right.x} ${right.y}`,
    labelX: (start.x + 2 * control.x + end.x) / 4,
    labelY: (start.y + 2 * control.y + end.y) / 4 - 6 + labelOffset
  }
}

type Gesture =
  | { kind: 'pan'; pointer: number; startX: number; startY: number; viewport: GraphViewport }
  | {
      kind: 'move'
      pointer: number
      id: string
      startX: number
      startY: number
      nodeX: number
      nodeY: number
      moved: boolean
    }
  | { kind: 'connect'; pointer: number; id: string }

/**
 * An editable node graph: pan by dragging the background or with the
 * arrow keys, zoom with the wheel or +/−, fit with F; drag a node to move
 * it, Shift-drag from a node onto another to connect them, and Delete
 * the selection. Nodes are positioned by the host, which renders each
 * card (usually a `GraphNode`) and keeps positions when `onMove` reports them.
 */
export function GraphEditor(props: GraphEditorProps) {
  const [viewport, setViewport] = createSignal<GraphViewport>({ x: 48, y: 48, scale: 1 })
  const [drag, setDrag] = createSignal<{ id: string; x: number; y: number } | null>(null)
  const [preview, setPreview] = createSignal<{ from: string; x: number; y: number } | null>(null)
  let element: HTMLElement | undefined
  let gesture: Gesture | null = null
  let fitted = false

  const positioned = createMemo(() => {
    const dragged = drag()
    return props.nodes.map(node =>
      dragged && dragged.id === node.id ? { ...node, x: dragged.x, y: dragged.y } : node
    )
  })
  const byId = createMemo(() => new Map(positioned().map(node => [node.id, node])))
  const toWorld = (clientX: number, clientY: number) => {
    const rect = element?.getBoundingClientRect()
    const view = viewport()
    return {
      x: (clientX - (rect?.left ?? 0) - view.x) / view.scale,
      y: (clientY - (rect?.top ?? 0) - view.y) / view.scale
    }
  }
  const nodeAt = (x: number, y: number) => {
    // Selected cards have a higher z-index. Otherwise the last card paints on top.
    let target: GraphEditorNode | undefined
    for (const node of positioned()) {
      if (x < node.x || x > node.x + node.width || y < node.y || y > node.y + node.height) continue
      if (node.id === props.selected) return node
      target = node
    }
    return target
  }
  const fit = () => {
    const rect = element?.getBoundingClientRect()
    if (!rect) return
    const bounds = [...untrack(positioned)]
    for (const { edge, labelX, labelY } of untrack(edges)) {
      bounds.push({ id: edge.id, x: labelX, y: labelY, width: 0, height: 0 })
    }
    setViewport(fitGraphViewport(bounds, rect.width, rect.height))
  }
  const zoom = (factor: number, clientX?: number, clientY?: number) => {
    const rect = element?.getBoundingClientRect()
    const view = viewport()
    const scale = Math.min(2.5, Math.max(0.15, view.scale * factor))
    const px = (clientX ?? (rect?.left ?? 0) + (rect?.width ?? 0) / 2) - (rect?.left ?? 0)
    const py = (clientY ?? (rect?.top ?? 0) + (rect?.height ?? 0) / 2) - (rect?.top ?? 0)
    setViewport({
      scale,
      x: px - ((px - view.x) / view.scale) * scale,
      y: py - ((py - view.y) / view.scale) * scale
    })
  }

  const onPointerDown = (event: PointerEvent) => {
    if (event.button !== 0) return
    const target = event.target as HTMLElement
    // Controls inside a card keep their own pointer handling.
    if (target.closest('button, input, textarea, select, [role="button"], [contenteditable]'))
      return
    const world = toWorld(event.clientX, event.clientY)
    const id = target.closest('[data-graph-node]')?.getAttribute('data-graph-node')
    const node = id ? byId().get(id) : undefined
    element?.setPointerCapture?.(event.pointerId)
    if (!node) {
      gesture = {
        kind: 'pan',
        pointer: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        viewport: viewport()
      }
      return
    }
    props.onSelect?.(node.id)
    if (event.shiftKey && props.onConnect) {
      gesture = { kind: 'connect', pointer: event.pointerId, id: node.id }
      setPreview({ from: node.id, ...world })
      return
    }
    gesture = {
      kind: 'move',
      pointer: event.pointerId,
      id: node.id,
      startX: world.x,
      startY: world.y,
      nodeX: node.x,
      nodeY: node.y,
      moved: false
    }
  }
  const onPointerMove = (event: PointerEvent) => {
    const current = gesture
    if (!current || current.pointer !== event.pointerId) return
    if (current.kind === 'pan') {
      setViewport({
        ...current.viewport,
        x: current.viewport.x + event.clientX - current.startX,
        y: current.viewport.y + event.clientY - current.startY
      })
      return
    }
    const world = toWorld(event.clientX, event.clientY)
    if (current.kind === 'connect') {
      setPreview({ from: current.id, ...world })
      return
    }
    const x = Math.round(current.nodeX + world.x - current.startX)
    const y = Math.round(current.nodeY + world.y - current.startY)
    if (!current.moved && Math.hypot(x - current.nodeX, y - current.nodeY) < 3) return
    current.moved = true
    setDrag({ id: current.id, x, y })
  }
  const onPointerCancel = (event: PointerEvent) => {
    if (gesture?.pointer !== event.pointerId) return
    gesture = null
    setPreview(null)
    setDrag(null)
  }
  const onPointerUp = (event: PointerEvent) => {
    const current = gesture
    if (!current || current.pointer !== event.pointerId) return
    gesture = null
    if (current.kind === 'pan') {
      if (Math.hypot(event.clientX - current.startX, event.clientY - current.startY) < 3)
        props.onSelect?.(null)
      return
    }
    if (current.kind === 'connect') {
      setPreview(null)
      const world = toWorld(event.clientX, event.clientY)
      const target = nodeAt(world.x, world.y)
      if (target) props.onConnect?.(current.id, target.id)
      return
    }
    const dragged = drag()
    setDrag(null)
    if (current.moved && dragged) props.onMove?.(dragged.id, dragged.x, dragged.y)
  }
  const onKeyDown = (event: KeyboardEvent) => {
    if ((event.target as HTMLElement).closest('input, textarea, select, [contenteditable]')) return
    const step = 40
    const view = viewport()
    const pan: Record<string, [number, number]> = {
      ArrowLeft: [step, 0],
      ArrowRight: [-step, 0],
      ArrowUp: [0, step],
      ArrowDown: [0, -step]
    }
    if (event.target === element && pan[event.key]) {
      event.preventDefault()
      const [dx, dy] = pan[event.key]!
      setViewport({ ...view, x: view.x + dx, y: view.y + dy })
    } else if (event.key === '+' || event.key === '=') zoom(1.2)
    else if (event.key === '-') zoom(1 / 1.2)
    else if (event.key === 'f' || event.key === 'F') fit()
    else if ((event.key === 'Delete' || event.key === 'Backspace') && props.selected) {
      event.preventDefault()
      props.onDelete?.(props.selected)
    } else if (event.key === 'Escape') props.onSelect?.(null)
  }

  const bends = createMemo(() => {
    const pairs = new Map<string, number>()
    for (const edge of props.edges) pairs.set(`${edge.from}\u0000${edge.to}`, 0)
    return props.edges.map(edge => {
      const pair = `${edge.from}\u0000${edge.to}`
      const offset = pairs.get(pair)!
      pairs.set(pair, offset + 48)
      // Opposite edges bow apart. Further edges in each direction fan out.
      const opposite = edge.from !== edge.to && pairs.has(`${edge.to}\u0000${edge.from}`)
      return (opposite ? 28 : 0) + offset
    })
  })
  const edges = createMemo(() => {
    const nodes = byId()
    return props.edges.flatMap((edge, index) => {
      const from = nodes.get(edge.from)
      const to = nodes.get(edge.to)
      if (!from || !to) return []
      const bend = bends()[index]!
      return [{ edge, ...graphEdgePath(from, to, bend) }]
    })
  })

  return (
    <GraphCanvas
      ref={canvas => {
        element = canvas
        if (!fitted) {
          fitted = true
          queueMicrotask(fit)
        }
      }}
      tabindex={0}
      class={props.class}
      ariaLabel={props.ariaLabel}
      viewport={viewport()}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={onPointerUp}
      onPointerCancel={onPointerCancel}
      onWheel={event => {
        event.preventDefault()
        zoom(Math.exp(-event.deltaY * 0.0015), event.clientX, event.clientY)
      }}
      onKeyDown={onKeyDown}
      overlay={props.overlay}
      wires={
        <>
          <For each={edges()}>
            {entry => (
              <GraphWire
                path={entry.path}
                color={entry.edge.color ?? 'var(--salp-text-muted)'}
                dashed={entry.edge.dashed}
                emphasis={entry.edge.emphasis}
                selected={props.selected === entry.edge.id}
                label={entry.edge.label}
                labelX={entry.labelX}
                labelY={entry.labelY}
                ariaLabel={entry.edge.label ?? `${entry.edge.from} to ${entry.edge.to}`}
                onSelect={props.onSelect ? () => props.onSelect?.(entry.edge.id) : undefined}
              />
            )}
          </For>
          <Show when={preview()}>
            {current => {
              const from = () => byId().get(current().from)
              return (
                <Show when={from()}>
                  {node => (
                    <GraphWirePreview
                      path={`M ${node().x + node().width / 2} ${node().y + node().height / 2} L ${current().x} ${current().y}`}
                      color="var(--salp-accent)"
                    />
                  )}
                </Show>
              )
            }}
          </Show>
        </>
      }
    >
      <For each={positioned()}>
        {node => (
          <div data-graph-node={node.id}>
            {props.renderNode(node, { selected: props.selected === node.id })}
          </div>
        )}
      </For>
    </GraphCanvas>
  )
}
