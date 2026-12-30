import { GraphView, neighbour } from '@salpland/catena'
import { NONE, SELECTED } from '@salpland/catena/graph'
import { readGraphTheme, watchGraphTheme } from '@salpland/ui/graph-theme'
import { prepareGraphs } from '~/utils/graphPreparation'
import { watchGpuPreference } from '~/utils/idePreferences'
import type {
  DialogueSource,
  SceneChange
} from '../../../app/features/dialogue/runtime/dialogueSource'
import { DialogueGraph } from './dialogueGraph'

prepareGraphs()

export class DialogueCanvas {
  readonly map: DialogueGraph
  readonly view: GraphView
  private readonly stops: (() => void)[]
  private active?: object
  constructor(
    file: DialogueSource,
    private readonly choose: (index: number) => void
  ) {
    const map = (this.map = new DialogueGraph(file))
    const view = (this.view = new GraphView(map.graph, map, {
      legalTypes: () => 0,
      connect() {},
      selected: () => {
        const node = view.scene.hoveredNode
        if (node !== NONE && map.graph.hasFlag(node, SELECTED)) this.open(node)
      }
    }))
    view.isReadonly = true
    view.shouldFit = true
    view.startScale = 0.65
    view.element.setAttribute('role', 'application')
    view.element.setAttribute('aria-label', 'Scene map')
    view.element.addEventListener('keydown', this.key)
    const theme = () =>
      view.setTheme(
        readGraphTheme(document.body, ({ muted, accent, danger }) => ({
          kinds: [muted, accent, danger],
          pins: [muted, accent],
          wires: [accent, danger],
          dashed: [false, true]
        }))
      )
    theme()
    this.stops = [watchGraphTheme(theme), watchGpuPreference(wanted => void view.useGpu(wanted))]
    file.listeners.add(this.update)
  }
  private readonly update = (change: SceneChange) => {
    this.map.update(change)
    this.view.invalidate()
  }
  private open(node: number) {
    const id = this.map.owners.get(node)
    const item = id && this.map.file.owners.get(id)
    if (item) this.choose(item.index)
  }
  select(id?: object) {
    const { graph, nodes } = this.map
    const old = this.active && nodes.get(this.active),
      node = id && nodes.get(id)
    if (old !== undefined && old !== node) graph.setFlag(old, SELECTED, false)
    this.active = id
    if (node !== undefined) {
      graph.setFlag(node, SELECTED, true)
      this.view.element.setAttribute(
        'aria-label',
        'Scene map, ' + this.map.label(graph.firstRow[node]!)
      )
    }
    this.view.invalidate()
  }
  private readonly key = (event: KeyboardEvent) => {
    const direction = /^Arrow(Left|Right|Up|Down)$/.exec(event.key)?.[1]?.toLowerCase()
    if (direction) {
      const node = this.active && this.map.nodes.get(this.active)
      if (node !== undefined) {
        const next = neighbour(this.map.graph, node, direction as 'left' | 'right' | 'up' | 'down')
        if (next !== NONE) {
          this.open(next)
          this.select(this.map.owners.get(next))
          this.view.fit(true)
        }
      }
    } else if (event.key === 'Home' || event.key === 'f') this.view.fit()
    else return
    event.preventDefault()
    event.stopPropagation()
  }
  dispose() {
    this.map.file.listeners.delete(this.update)
    for (const stop of this.stops) stop()
    this.view.element.removeEventListener('keydown', this.key)
    this.view.dispose()
    this.view.element.remove()
  }
}
