import { createSignal, createUniqueId, For, onSettled, Show, untrack } from 'solid-js'
import type { FeatureGroup, ProjectFiles } from '@salpland/ide-extension-api'
import {
  Button,
  GraphCanvas,
  GraphNode,
  GraphRow,
  GraphWire,
  type GraphViewport
} from '@salpland/ui'
import { cardHeight, cardWidth, layoutGroup } from './layout'

const fileName = (path: string) => path.split('/').at(-1) ?? path
const kindLabel = (kind: string) =>
  kind
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]/g, ' ')
    .toLowerCase()
const wireColor = 'var(--salp-info)'
const panKeys: Record<string, [number, number]> = {
  ArrowLeft: [48, 0],
  ArrowRight: [-48, 0],
  ArrowUp: [0, 48],
  ArrowDown: [0, -48]
}

export function DependencyGraph(props: {
  group: FeatureGroup
  files: Pick<ProjectFiles, 'icon' | 'open'>
}) {
  const group = untrack(() => props.group)
  const graph = layoutGroup(group)
  const marker = `dependency-arrow-${createUniqueId()}`
  const [viewport, setViewport] = createSignal<GraphViewport>({ x: 24, y: 24, scale: 1 })
  const [openError, setOpenError] = createSignal('')
  const [opening, setOpening] = createSignal(false)
  let canvas!: HTMLElement
  let drag: { id: number; x: number; y: number } | undefined

  function fit() {
    const { clientWidth: width, clientHeight: height } = canvas
    const scale = Math.max(
      0.1,
      Math.min(1, (width - 44) / graph.width, (height - 44) / graph.height)
    )
    setViewport({
      scale,
      x: (width - graph.width * scale) / 2,
      y: (height - graph.height * scale) / 2
    })
  }
  onSettled(() => {
    fit()
    const resize = new ResizeObserver(fit)
    resize.observe(canvas)
    return () => resize.disconnect()
  })
  function pan(x: number, y: number) {
    setViewport(view => ({ ...view, x: view.x + x, y: view.y + y }))
  }
  function zoom(factor: number, x = canvas.clientWidth / 2, y = canvas.clientHeight / 2) {
    setViewport(view => {
      const scale = Math.max(0.1, Math.min(2, view.scale * factor))
      const ratio = scale / view.scale
      return { scale, x: x - (x - view.x) * ratio, y: y - (y - view.y) * ratio }
    })
  }
  async function openFile(path: string) {
    setOpenError('')
    setOpening(true)
    try {
      await props.files.open(path)
    } catch (cause) {
      setOpenError(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setOpening(false)
    }
  }

  return (
    <section class="relative flex min-h-0 min-w-0 flex-1">
      <GraphCanvas
        ref={element => {
          canvas = element
        }}
        viewport={viewport()}
        ariaLabel="Feature dependency graph"
        tabindex="0"
        class="cursor-grab active:cursor-grabbing"
        onPointerDown={event => {
          if (
            event.button !== 0 ||
            (event.target instanceof Element && event.target.closest('button'))
          )
            return
          canvas.setPointerCapture(event.pointerId)
          drag = { id: event.pointerId, x: event.clientX, y: event.clientY }
        }}
        onPointerMove={event => {
          if (drag?.id !== event.pointerId) return
          pan(event.clientX - drag.x, event.clientY - drag.y)
          drag = { id: event.pointerId, x: event.clientX, y: event.clientY }
        }}
        onLostPointerCapture={() => {
          drag = undefined
        }}
        onWheel={event => {
          const bounds = canvas.getBoundingClientRect()
          zoom(
            Math.exp(-event.deltaY * 0.002),
            event.clientX - bounds.left,
            event.clientY - bounds.top
          )
        }}
        onKeyDown={event => {
          if (event.target !== canvas) return
          const delta = panKeys[event.key]
          if (delta) {
            event.preventDefault()
            pan(...delta)
          }
        }}
        wires={
          <>
            <defs>
              <marker
                id={marker}
                viewBox="0 0 8 8"
                refX="7"
                refY="4"
                markerWidth="8"
                markerHeight="8"
                markerUnits="userSpaceOnUse"
                orient="auto-start-reverse"
              >
                <path d="M 0 0 L 8 4 L 0 8 Z" fill={wireColor} />
              </marker>
            </defs>
            <For each={graph.wires}>
              {wire => (
                <GraphWire
                  path={wire.path}
                  color={wireColor}
                  marker-start={wire.mutual ? `url(#${marker})` : undefined}
                  marker-end={`url(#${marker})`}
                />
              )}
            </For>
          </>
        }
      >
        <For each={graph.nodes} keyed={node => node.path}>
          {node => {
            const appearance = () => props.files.icon(node().path, node().kind)
            return (
              <GraphNode
                tabindex={-1}
                class="[&_.salp-graph-node-header]:cursor-inherit [&_.salp-graph-node-header]:active:cursor-inherit"
                x={node().x}
                y={node().y}
                width={cardWidth}
                height={cardHeight}
                icon={appearance().icon}
                accent={appearance().color ?? 'var(--salp-text-muted)'}
                primary={node().path === group.seedPath}
                title={<span title={node().path}>{fileName(node().path)}</span>}
                ariaLabel={node().path}
              >
                <GraphRow label={node().identifiers[0] ?? kindLabel(node().kind)}>
                  <Button
                    class="ms-auto"
                    size="2xs"
                    variant="ghost"
                    icon="i-lucide-arrow-up-right"
                    aria-label={`Open file ${node().path}`}
                    title="Open file"
                    disabled={opening()}
                    onClick={() => void openFile(node().path)}
                  />
                </GraphRow>
              </GraphNode>
            )
          }}
        </For>
      </GraphCanvas>
      <div class="absolute bottom-3 left-3 flex items-center gap-1 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] p-1 shadow-md">
        <Button
          size="sm"
          variant="ghost"
          icon="minus"
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => zoom(0.8)}
        />
        <span class="w-10 text-center text-xs tabular-nums text-[var(--salp-text-muted)]">
          {Math.round(viewport().scale * 100)}%
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon="plus"
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => zoom(1.25)}
        />
        <Button
          size="sm"
          variant="ghost"
          icon="maximize"
          aria-label="Fit graph"
          title="Fit graph"
          onClick={fit}
        />
      </div>
      <Show when={openError()}>
        <p
          role="alert"
          class="absolute top-3 left-3 rounded-md border border-[var(--salp-danger)] bg-[var(--salp-surface)] px-3 py-2 text-xs text-[var(--salp-danger)]"
        >
          {openError()}
        </p>
      </Show>
    </section>
  )
}
