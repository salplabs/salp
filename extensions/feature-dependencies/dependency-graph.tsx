import { createSignal, onCleanup, onSettled, Show, untrack } from 'solid-js'
import type { FeatureGroup, ProjectFiles } from '@salplabs/ide-extension-api'
import { GraphView, neighbour } from '@salplabs/catena'
import {
  Graph,
  heightOf,
  leftPin,
  NONE,
  rightPin,
  rowBits,
  SELECTED,
  type Texts
} from '@salplabs/catena/graph'
import { Button } from '@salplabs/ui'
import { readGraphTheme, watchGraphTheme } from '@salplabs/ui/graph-theme'
import { layoutGroup } from './layout'

const CARD = { width: 240, height: heightOf(2) }
const PIN = 1

const fileName = (path: string) => path.split('/').at(-1) ?? path
const kindLabel = (kind: string) =>
  kind
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[_-]/g, ' ')
    .toLowerCase()
const messageOf = (cause: unknown) => (cause instanceof Error ? cause.message : String(cause))

/** The files of a feature as cards, with a wire from each to those it uses. */
export function DependencyGraph(props: {
  group: FeatureGroup
  files: Pick<ProjectFiles, 'icon' | 'open'>
}) {
  const group = untrack(() => props.group)
  const [selected, setSelected] = createSignal<string | null>(null)
  const [zoom, setZoom] = createSignal(100)
  const [openError, setOpenError] = createSignal('')
  let canvas!: HTMLDivElement

  async function openFile(path: string | null) {
    if (!path) return
    setOpenError('')
    try {
      await props.files.open(path)
    } catch (cause) {
      setOpenError(messageOf(cause))
    }
  }

  const { graph, colors, paths, texts } = untrack(() => createGraph(group, props.files))
  const view = new GraphView(graph, texts, {
    legalTypes: () => 0,
    connect() {},
    selected: () => setSelected(selectedPath()),
    open: node => void openFile(node === NONE ? null : paths[node]!),
    drawn: () => setZoom(Math.round(view.scene.scale * 100))
  })
  const selectedNode = () => {
    for (let at = 0; at < graph.nodeCount; at++)
      if (graph.hasFlag(graph.order[at]!, SELECTED)) return graph.order[at]!
    return NONE
  }
  const selectedPath = () => (selectedNode() === NONE ? null : paths[selectedNode()]!)
  const applyTheme = () =>
    view.setTheme(
      readGraphTheme(document.body, ({ info, muted }, read) => ({
        kinds: colors.map(color => (color ? read(color) : muted)),
        pins: [muted, info],
        wires: [info],
        dashed: [false]
      }))
    )
  view.isReadonly = true
  view.shouldFit = true
  view.element.setAttribute('role', 'application')
  view.element.setAttribute('aria-label', 'Feature dependency graph')
  view.element.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    const direction = /^Arrow(Left|Right|Up|Down)$/.exec(event.key)?.[1]!.toLowerCase()
    if (direction) {
      const from = selectedNode()
      const next = from === NONE ? graph.order[0]! : neighbour(graph, from, direction as 'left')
      if (next === NONE) return
      view.selectNone()
      graph.setFlag(next, SELECTED, true)
      setSelected(paths[next]!)
      view.invalidate()
    } else if (event.key === 'Enter') void openFile(selectedPath())
    else if (event.key === 'Home') view.fit()
    else return
    event.preventDefault()
  })
  applyTheme()
  const stop = watchGraphTheme(applyTheme)
  onSettled(() => {
    canvas.append(view.element)
    view.measure()
  })
  onCleanup(() => {
    stop()
    view.dispose()
  })

  const zoomBy = (factor: number) => {
    const { width, height } = view.scene
    view.zoom(factor, width / 2, height / 2)
  }
  return (
    <section class="relative flex min-h-0 min-w-0 flex-1">
      <div
        ref={canvas}
        class="min-h-0 min-w-0 flex-1 overflow-hidden bg-[var(--salp-graph-canvas)]"
      />
      <div class="absolute bottom-3 left-3 flex items-center gap-1 rounded-lg border border-[var(--salp-border)] bg-[var(--salp-surface)] p-1 shadow-md">
        <Button
          size="sm"
          variant="ghost"
          icon="minus"
          aria-label="Zoom out"
          title="Zoom out"
          onClick={() => zoomBy(0.8)}
        />
        <span class="w-10 text-center text-xs tabular-nums text-[var(--salp-text-muted)]">
          {zoom()}%
        </span>
        <Button
          size="sm"
          variant="ghost"
          icon="plus"
          aria-label="Zoom in"
          title="Zoom in"
          onClick={() => zoomBy(1.25)}
        />
        <Button
          size="sm"
          variant="ghost"
          icon="maximize"
          aria-label="Fit graph"
          title="Fit graph"
          onClick={() => view.fit()}
        />
        <Button
          size="sm"
          variant="ghost"
          icon="i-lucide-arrow-up-right"
          disabled={!selected()}
          title="Double-click a card to open its file"
          onClick={() => void openFile(selected())}
        >
          Open file
        </Button>
        <Show when={selected()}>
          {path => (
            <span
              role="status"
              class="max-w-80 truncate pe-2 text-xs text-[var(--salp-text-muted)]"
            >
              {path()}
            </span>
          )}
        </Show>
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

/** The cards, the color of every kind of card, and the file of every card. */
function createGraph(group: FeatureGroup, files: Pick<ProjectFiles, 'icon'>) {
  const graph = new Graph()
  const { nodes, targets } = layoutGroup(group, CARD)
  const colors: string[] = []
  const paths: string[] = []
  const members: FeatureGroup['members'][number][] = []
  const byPath = new Map<string, number>()
  const used = new Set([...targets.values()].flatMap(uses => [...uses]))
  for (const { member, x, y } of nodes) {
    const color = files.icon(member.path, member.kind).color ?? ''
    if (!colors.includes(color) && colors.length < 16) colors.push(color)
    const node = graph.addNode(Math.max(0, colors.indexOf(color)))
    paths[node] = member.path
    members[node] = member
    byPath.set(member.path, node)
    graph.setRowCount(node, 2)
    const row = graph.firstRow[node]!
    const pins = rowBits(used.has(member.path) ? PIN : 0, targets.has(member.path) ? PIN : 0)
    graph.setRow(row, pins)
    graph.sizeNode(node, CARD.width, CARD.height)
    graph.moveNode(node, x, y)
  }
  const header = (path: string) => graph.firstRow[byPath.get(path)!]!
  for (const [from, uses] of targets)
    for (const to of uses) graph.connect(rightPin(header(from)), leftPin(header(to)))
  const texts: Texts = {
    label(row) {
      const { path, identifiers, kind } = members[graph.nodeOfRow(row)]!
      return graph.indexOfRow(row) ? (identifiers[0] ?? kindLabel(kind)) : fileName(path)
    },
    detail(row) {
      const { path, kind } = members[graph.nodeOfRow(row)]!
      if (graph.indexOfRow(row)) return ''
      return path === group.seedPath ? 'this file' : kindLabel(kind)
    }
  }
  return { graph, colors, paths, texts }
}
