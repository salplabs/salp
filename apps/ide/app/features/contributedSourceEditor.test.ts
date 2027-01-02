import { createSignal, flush } from '@solidjs/signals'
import { expect, it, beforeAll, vi } from 'vitest'
import { fileCategory } from '~/files/editorDefaults'
import { sourceTab } from '~/workbench/editor/tabDefinition'
import { showSession } from '~/workbench/editor/pane.fixture'
import { defineDocumentEditor, type DocumentModel } from '~/workbench/studio/ui/documentEditor'
import { editorCatalog, replaceEditors } from '../../test/editors'
import { useWorkspace } from '../../test/workspace'

const exampleTab = sourceTab('example-source', 'Example')
declare module '~/workbench/tabs/editorTabs' {
  interface ContributedEditorTabs {
    'example-source'?: ReturnType<typeof exampleTab>
  }
}

const example = defineDocumentEditor({
  tab: exampleTab,
  icon: 'i-example',
  category: fileCategory('example', 'Examples', 'pencil'),
  load: async () => () => null
})

beforeAll(() => {
  const restore = replaceEditors([...editorCatalog().definitions, example])
  return restore
})

it('opens, reuses, renames and closes a feature-defined source tab without shell cases', async () => {
  const workspace = useWorkspace()
  const input = { path: 'BP/entities/cow.json', content: '{}' }
  const open = () =>
    workspace.openSourceEditor(input, document => exampleTab({ path: document.path }))
  const first = open()
  expect(open().tab.id).toBe(first.tab.id)
  expect(workspace.resources.documents()).toHaveLength(1)
  await workspace.editors.ensure(example.kind)
  const session = workspace.tabHost.acquire(first.tab)
  const emit = vi.fn()
  const [readonly, setReadonly] = createSignal(false)
  const view = showSession(workspace.editors.parts(example.kind)!, session, {
    services: () => ({ readonly: readonly() }),
    emit
  })
  try {
    const model = view.model<DocumentModel>()
    expect(model.source).toBe(workspace.getResource(input.path))
    expect(model.readonly()).toBe(false)
    await model.source.commit('{"changed":true}')
    expect(view.handle()?.canUndo?.()).toBe(true)
    await view.handle()?.undo?.()
    expect(model.source.source.value).toBe('{}')
    await view.handle()?.redo?.()
    expect(model.source.source.value).toBe('{"changed":true}')
    setReadonly(true)
    flush()
    expect(model.readonly()).toBe(true)
    model.openSource()
    expect(emit).toHaveBeenCalledWith({ type: 'open-source', path: input.path }, first.tab.id)
  } finally {
    view.dispose()
  }
  workspace.remapPath('BP/entities', 'BP/mobs')
  expect(first.tab.path).toBe('BP/mobs/cow.json')
  expect(first.tab.title).toBe('Example · cow.json')
  expect(workspace.groupStore.referencesPath('BP/mobs/cow.json')).toBe(true)
  workspace.groupStore.closeTab(first.tab.id)
  expect(workspace.groupStore.listTabs()).toEqual([])
  await workspace.disposeActivation()
})
