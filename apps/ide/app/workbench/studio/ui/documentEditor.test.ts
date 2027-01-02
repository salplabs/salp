import { expect, it } from 'vitest'
import { fileCategory } from '~/files/editorDefaults'
import { sourceTab } from '~/workbench/editor/tabDefinition'
import { EditorResourceRegistry } from '~/workbench/resources/editorResourceStore'
import { defineDocumentEditor } from './documentEditor'

it('leaves no document handle behind when the editor context fails', async () => {
  const tab = sourceTab('dialogue', 'Dialogue')
  const editor = defineDocumentEditor({
    tab,
    icon: 'i-example',
    category: fileCategory('dialogue', 'Dialogue', 'pencil'),
    load: async () => ({
      component: () => null,
      createPane: () => {
        throw new Error('Unexpected pane')
      },
      context() {
        throw new Error('Missing context')
      }
    })
  })
  const { session } = await editor.load!()
  const resources = new EditorResourceRegistry()
  const input = tab({ path: 'dialogue.json' })
  const handle = resources.acquireDocument(input.path, { initialSource: '{}' })
  try {
    expect(() => session.createSession({ tab: input, resources })).toThrow('Missing context')
    handle.release()
    expect(resources.documents()).toHaveLength(0)
  } finally {
    resources.clear()
  }
})
