import { singleSelection } from '@salpland/pegea/document'
import { NONE, rightPin } from '@salpland/catena/graph'
import { createRoot, flush } from 'solid-js'
import { expect, it } from 'vitest'
import { createDialogueStudio } from '../../../app/features/dialogue/runtime/createDialogueStudio'
import { DialogueSource } from '../../../app/features/dialogue/runtime/dialogueSource'
import { canonicalFeatureFixture } from '../../runtime/editor/remainders/canonicalFeatureFixture'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'
import { DialogueGraph } from './dialogueGraph'

const TAGS = ['a', 'b', 'c', 'd', 'e', 'nowhere']

function groups(map: DialogueSource['tags']) {
  return [...map]
    .map(([tag, items]) => `${tag}: ${[...items].map(item => item.index).sort()}`)
    .sort()
}

/** Everything the index knows, without the order in which it learned it. */
function known(file: DialogueSource) {
  return {
    items: file.items.map(({ index, entry, scene, keys, issues }) => ({
      index,
      entry,
      scene,
      keys,
      issues
    })),
    tags: groups(file.tags),
    incoming: groups(file.incoming),
    targets: file.targets,
    problems: [...file.problems].map(item => item.index).sort((a, b) => a - b),
    owners: file.owners.size,
    rows: file.items.map(({ row }) => [
      row.open.length,
      row.close.length,
      ...row.buttons.map(button => button.commands.length)
    ])
  }
}

/** What the map shows, wherever its cards are. */
function shown({ graph, file, nodes, missing }: DialogueGraph) {
  const cards = new Map<number, string>()
  for (const item of file.items) cards.set(nodes.get(item.row.id)!, `#${item.index}`)
  for (const [tag, node] of missing) cards.set(node, `missing ${tag}`)
  const rows = new Map<number, string>()
  for (const [node, card] of cards)
    for (let i = 0; i < graph.rowCount[node]!; i++) rows.set(graph.firstRow[node]! + i, card)
  return [...rows]
    .map(([row, card]) => {
      const wire = graph.firstWire[rightPin(row)]!
      const goal = wire === NONE ? '' : rows.get(graph.wireTo(wire) >> 1)
      return `${card} ${graph.strings.text(graph.label[row]!)} -> ${goal}`
    })
    .sort()
}

it.each([1, 2, 3, 4, 5, 6, 7, 8, 193])(
  'keeps index and map as if they were new, with seed %i',
  async start => {
    let seed = start * 104729
    const pick = (count: number) => {
      seed = (Math.imul(1664525, seed) + 1013904223) >>> 0
      return Math.floor((seed / 4294967296) * count)
    }
    const scenes = TAGS.slice(0, 5).map((tag, i) => ({
      scene_tag: tag,
      text: 'x',
      on_open_commands: [
        '/say 1',
        `/dialogue open @s @p ${TAGS[(i + 2) % 6]}`,
        // Several references to one scene, so deleting it takes a command from many others.
        ...(start % 2 ? ['/dialogue change @s e', '/dialogue change @s e'] : [])
      ],
      buttons: [{ name: 'n', commands: [`/dialogue change @s ${TAGS[(i + 1) % 6]}`] }]
    }))
    const source = { format_version: '1.17', 'minecraft:npc_dialogue': { scenes } }
    const fixture = await canonicalFeatureFixture(
      'dialogue',
      JSON.stringify(source, null, 2),
      modelValue => ({ modelValue })
    )
    const [api, dispose] = createRoot(stop => {
      const { props, runtime } = useCanonicalFeature(fixture.model())
      return [createDialogueStudio(props, runtime), stop] as const
    })
    const file = api.file()
    const map = new DialogueGraph(file)
    file.listeners.add(change => map.update(change))
    const { document } = fixture.resource
    const { dialogue } = api.exposed.capabilities
    const actions = [
      () => dialogue.addScene(),
      () => dialogue.duplicateScene(),
      () => (file.items.length > 2 ? dialogue.deleteScene() : undefined),
      () => api.reorderScenes(pick(file.items.length), pick(file.items.length)),
      () => {
        api.setPendingTag(TAGS[pick(6)]!)
        return api.commitTag()
      },
      () => api.addButton(),
      () => api.removeButton(0),
      () => api.moveButton(0, 1),
      () => api.updateButtonCommandTarget(0, TAGS[pick(6)]!),
      () => api.setSceneField('text', `v${pick(5)}`),
      () => {
        // As someone who types in the code editor beside it.
        const entry = file.tape.named(file.items[pick(file.items.length)]!.entry, 'text')
        const [from, to] = [file.tape.start(entry), file.tape.end(entry)]
        document.edit({ changes: [{ from, to, insert: document.text.create('"typed"') }] })
      },
      () => void document.history.undo(document, singleSelection(0)),
      () => void document.history.undo(document, singleSelection(0)),
      () => void document.history.redo(document, singleSelection(0)),
      // Saving with "format on save", which is not an undo step of its own.
      () => {
        indent = indent === 2 ? 4 : 2
        return fixture.resource.transform(text => JSON.stringify(JSON.parse(text), null, indent), {
          amend: true
        })
      }
    ]
    let indent = 2
    try {
      for (let step = 0; step < 150; step++) {
        const action = pick(actions.length)
        if (action < 11) api.selectedSceneIndex[1](pick(file.items.length))
        flush()
        await actions[action]!()
        flush()
        const fresh = new DialogueSource(document)
        expect(known(file), `step ${step}, action ${action}`).toEqual(known(fresh))
        expect(shown(map), `step ${step}, action ${action}`).toEqual(
          shown(new DialogueGraph(fresh))
        )
        fresh.dispose()
      }
    } finally {
      dispose()
      fixture.dispose()
    }
  }
)
