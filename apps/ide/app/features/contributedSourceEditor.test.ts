import { expect, it } from 'vitest'
import { createTabId, type IdeTabBase } from '~/workbench/editor/ideTabs'
import { installEditor } from '../../test/editors'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'

interface ExampleSourceTab extends IdeTabBase {
  kind: 'example-source'
  sourceDocument: true
  path: string
}
declare module '~/workbench/editor/ideTabs' {
  interface ContributedEditorTabs {
    'example-source'?: ExampleSourceTab
  }
}

installEditor('example-source', { icon: 'i-example', titlePrefix: 'Example' })

it('opens, reuses, renames and closes a feature-defined source tab without shell cases', async () => {
  const workspace = useIdeWorkspace()
  const input = { path: 'BP/entities/cow.json', content: '{}' }
  const open = () =>
    workspace.openSourceEditor(input, (document): ExampleSourceTab => ({
      id: createTabId(),
      kind: 'example-source',
      path: document.path,
      sourceDocument: true,
      title: 'Example · cow.json',
      preview: false
    }))
  const first = open()
  expect(open().tab.id).toBe(first.tab.id)
  expect(workspace.resources.documents()).toHaveLength(1)
  workspace.remapPath('BP/entities', 'BP/mobs')
  expect(first.tab.path).toBe('BP/mobs/cow.json')
  expect(first.tab.title).toBe('Example · cow.json')
  expect(workspace.groupStore.referencesPath('BP/mobs/cow.json')).toBe(true)
  workspace.groupStore.closeTab(first.tab.id)
  expect(workspace.groupStore.listTabs()).toEqual([])
  await workspace.disposeActivation()
})
