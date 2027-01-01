import { readTextDocument } from '~/workbench/editor/sourceText'
import { kindOf, NONE } from '@salplabs/catena/graph'
import { FLOW_LAYOUT_FILE, type EventSlot } from '@salplabs/editor-flow'
import { createDocumentResource } from '~/workbench/resources/documentResource'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { FlowPane, type FlowPaneOptions } from './flowPane'

export const ENTITY = `{
  "format_version": "1.21.0",
  "minecraft:entity": {
    "description": { "identifier": "demo:cow" },
    "components": {
      "minecraft:health": { "value": 10, "max": 20 }
    },
    "component_groups": {
      "demo:baby": {
        "minecraft:ageable": { "duration": 1200 }
      }
    },
    "events": {
      "demo:born": { "add": { "component_groups": ["demo:baby"] } },
      "demo:grown": {}
    }
  }
}
`

const open: (() => void)[] = []

/** Two real documents with a pane on them, as in an open tab. */
export async function openFlowPane(
  source = ENTITY,
  layoutSource = '',
  options: Partial<FlowPaneOptions> = {}
) {
  const store = new EditorResourceRegistry()
  const acquire = (path: string, initialSource: string) =>
    store.acquire(`document:text:${path}`, () =>
      createDocumentResource<unknown>({
        identity: path,
        sourcePath: path,
        initialSource,
        readValue: readTextDocument
      })
    ).resource
  const entity = acquire('entities/cow.json', source)
  const layout = acquire(FLOW_LAYOUT_FILE, layoutSource)
  await Promise.all([entity.flush(), layout.flush()])
  const pane = new FlowPane({ filePath: 'entities/cow.json', source: entity, layout, ...options })
  open.push(() => {
    pane.dispose()
    entity.dispose()
    layout.dispose()
  })
  /** The card with a name, or with the component of that name. There can be an event and a group with the same one. */
  const card = (title: string, kind?: number): number => {
    const { graph } = pane.flow
    for (let at = 0; at < graph.nodeCount; at++) {
      const node = graph.order[at]!
      const isKind = kind === undefined || kindOf(graph.look[node * 2]!) === kind
      const isNamed = pane.title(node) === title || pane.keyOf(node) === `minecraft:${title}`
      if (isKind && isNamed) return node
    }
    return NONE
  }
  return {
    pane,
    entity,
    layout,
    card,
    header: (title: string) => pane.flow.graph.firstRow[card(title)]!,
    json: () => JSON.parse(entity.document.text.toString())['minecraft:entity'],
    places: () => layout.document.text.toString()
  }
}

/** What the language server knows about a component that can trigger one event. */
export const offerSlots = (pane: FlowPane, slots: Record<string, EventSlot[]>): void =>
  pane.catalogs.catalog.set({
    ...pane.catalogs.catalog.now,
    slots: new Map(Object.entries(slots))
  })

export function closeFlowPanes(): void {
  for (const close of open.splice(0)) close()
}
