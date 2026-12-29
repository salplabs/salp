import { singleSelection } from '@salpland/pegea/document'
import { it, expect } from 'vitest'
import { createRoot, flush } from 'solid-js'
import { canonicalFeatureFixture } from '../../runtime/editor/remainders/canonicalFeatureFixture'
import { useCanonicalFeature } from '../studio/useCanonicalFeature'
import { createDialogueStudio } from '../../../app/features/dialogue/runtime/createDialogueStudio'
import { DialogueGraph } from './dialogueGraph'
// SALP_DIALOGUE_BENCH=1 pnpm -C apps/ide test dialogue.speed --silent=false
// Use "flush" instead of "1" to include the asynchronous resource parse and
// publication after every action, as in the before/after comparison.
const mode = process.env.SALP_DIALOGUE_BENCH
const barrier = mode === 'flush'
it.runIf(!!mode)(
  'bounds scene editing and graph construction',
  async () => {
    for (const n of [20, 200, 2000]) {
      const source = JSON.stringify(
        {
          format_version: '1.20.80',
          'minecraft:npc_dialogue': {
            scenes: Array.from({ length: n }, (_, i) => ({
              scene_tag: 'tag' + i,
              text: 'Dialogue ' + i,
              buttons: [{ name: 'Next', commands: ['/dialogue change @s tag' + ((i + 1) % n)] }]
            }))
          }
        },
        null,
        2
      )
      const times: Record<string, number[]> = {}
      for (let i = 0; i < 22; i++) {
        const f = await canonicalFeatureFixture('dialogue', source, modelValue => ({ modelValue }))
        try {
          let start = performance.now()
          const [api, dispose] = createRoot(stop => {
            const feature = useCanonicalFeature(f.model())
            return [createDialogueStudio(feature.props, feature.runtime), stop] as const
          })
          function read() {
            flush()
            api.selectedScene()
            api.filteredScenes()
            api.issueCount()
            api.sceneTargetItems()
            api.langKeySuggestions()
            api.selectedText()
          }
          function end(name: string) {
            if (i) (times[name] ??= []).push(performance.now() - start)
            start = performance.now()
          }
          try {
            read()
            end('open')
            const graph = new DialogueGraph(api.file())
            end('map')
            if (!barrier) api.file().listeners.add(event => graph.update(event))
            api.sceneQuery[1]('gue 15')
            read()
            end('search')
            api.sceneQuery[1]('')
            read()
            start = performance.now()
            api.setSceneField('text', 'Edit')
            if (barrier) await f.resource.flush()
            read()
            end('type')
            api.updateCommands('open', ['/say hello'], { previous: [], origins: [null], ids: [{}] })
            if (barrier) await f.resource.flush()
            read()
            end('command')
            api.setPendingTag('renamed')
            await api.commitTag()
            if (barrier) await f.resource.flush()
            read()
            end('rename')
            await api.reorderScenes(0, 1)
            if (barrier) await f.resource.flush()
            read()
            end('move')
            await api.exposed.capabilities.dialogue.addScene()
            if (barrier) await f.resource.flush()
            read()
            end('add')
            await api.exposed.capabilities.dialogue.deleteScene()
            if (barrier) await f.resource.flush()
            read()
            end('delete')
            const doc = f.resource.document
            if (barrier) await f.resource.undo()
            else doc.history.undo(doc, singleSelection(0))
            read()
            end('undo')
            expect(api.scenes()).toHaveLength(n + 1)
            if (!barrier) {
              start = performance.now()
              await api.exposed.capabilities.dialogue.duplicateScene()
              read()
              end('duplicate')
              api.selectedSceneIndex[1](0)
              read()
              start = performance.now()
              api.setButtonField(0, 'name', 'Forward')
              read()
              end('choice')
              const entry = api.file().tape.named(api.file().items[n - 1]!.entry, 'text')
              const { tape } = api.file()
              start = performance.now()
              doc.edit({
                changes: [
                  {
                    from: tape.start(entry),
                    to: tape.end(entry),
                    insert: doc.text.create('"external"')
                  }
                ]
              })
              read()
              end('external')
              expect(api.scenes()[n - 1]?.text).toBe('external')
            }
          } finally {
            dispose()
          }
        } finally {
          f.dispose()
        }
      }
      for (const [name, values] of Object.entries(times)) {
        values.sort((a, b) => a - b)
        const median = values[10]!,
          p95 = values[19]!,
          max = values[20]!
        console.log(n, name, ...[median, p95, max].map(t => +t.toFixed(3)))
        // Opening builds the file index and the graph once. Edit limits include
        // live graph maintenance, but exclude the deferred save barrier.
        if (!barrier) {
          if (name === 'open' || name === 'map') expect(median, name).toBeLessThan(8.3)
          else expect(p95, name).toBeLessThan(1.7)
        } else if (!['open', 'map'].includes(name)) expect(median, name).toBeLessThan(3)
      }
    }
  },
  90000
)
