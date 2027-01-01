import { findPalette } from './flowPalettes'
import type { FlowPane } from './flowPane'

/** Finding cards by their names. */
export class FlowSearch {
  /** The cards that the list found last, for going from one to the next. */
  private matches: readonly number[] = []
  private match = -1

  constructor(private readonly pane: FlowPane) {}

  find(): void {
    const { scene } = this.pane.view
    this.pane.overlays.open({
      kind: 'palette',
      title: 'Find a card',
      x: scene.x + (scene.width / 2 - 170) / scene.scale,
      y: scene.y + 48 / scene.scale,
      sections: query => {
        const { sections, nodes } = findPalette(this.pane, query)
        this.matches = nodes
        this.match = -1
        return sections
      }
    })
  }

  findNext(): void {
    const nodes = this.matches.filter(node => this.pane.flow.graph.isLive(node))
    if (!nodes.length) {
      this.find()
      return
    }
    this.match = (this.match + 1) % nodes.length
    this.pane.selection.show(nodes[this.match]!)
  }
}
