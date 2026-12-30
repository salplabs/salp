import { expect, it } from 'vitest'
import { EditorDocument } from '@salpland/pegea/document'
import { DialogueSource } from '../../../app/features/dialogue/runtime/dialogueSource'
import { DialogueGraph } from './dialogueGraph'

it('updates links, missing targets and duplicate cards without replacing untouched nodes', () => {
  const doc = new EditorDocument(
    JSON.stringify({
      'minecraft:npc_dialogue': {
        scenes: [
          {
            scene_tag: 'a',
            text: 'intro',
            on_open_commands: ['/dialogue change @s b'],
            on_close_commands: ['/dialogue change @s absent']
          },
          { scene_tag: 'b', buttons: [{ name: 'back', commands: ['/dialogue change @s a'] }] },
          { scene_tag: 'b' }
        ]
      }
    })
  )
  const file = new DialogueSource(doc)
  try {
    const map = new DialogueGraph(file)
    file.listeners.add(event => map.update(event))
    const g = map.graph
    expect(g.nodeCount).toBe(4)
    expect(g.wireCount).toBe(3)
    const other = file.items[1]!
    const node = map.nodes.get(other.row.id)!
    const changes = g.watch()
    changes.clear()
    function replace(from: string, to: string) {
      const at = doc.text.toString().indexOf(from)
      doc.edit({ changes: [{ from: at, to: at + from.length, insert: doc.text.create(to) }] })
    }
    replace('intro', 'new text')
    expect(file.items[1]).toBe(other)
    expect(map.nodes.get(other.row.id)).toBe(node)
    expect(changes.contents.count).toBe(1)
    expect(changes.firstWire).toBe(Infinity)
    replace('absent', 'b')
    expect(g.nodeCount).toBe(3)
    expect(g.wireCount).toBe(3)
    expect(map.missing.size).toBe(0)
    replace('change @s b', 'change @s missing')
    expect(map.missing.has('missing')).toBe(true)
    expect(g.wireCount).toBe(3)
    g.unwatch(changes)
  } finally {
    file.dispose()
  }
})
