import { createRoot, createSignal, flush } from '@solidjs/signals'
import { expect, it } from 'vitest'
import type { EditorPane } from '~/workbench/editor/editorPane'
import { createEditorGroup } from './group'

type Input = Parameters<typeof createEditorGroup>

it('keeps the place of the toolbar only while the tab that shows still loads', () => {
  const tab = { id: 'model', kind: 'model-edit' }
  const props = {
    group: { id: 'group', activeTabId: tab.id },
    tabs: [tab],
    tabHost: { definitionRevision: () => 0, definitionRegistry: null }
  } as unknown as Input[0]
  const api = {
    activeTab: () => tab,
    groupTabs: () => [],
    tabDirty: () => false,
    tabSaving: () => false,
    tabSections: () => [],
    featureNavigation: {},
    renameGroup: () => null
  } as unknown as Input[1]
  const [studioPane, showStudioPane] = createSignal<EditorPane | null>(null)
  const [isStudioShown, showStudio] = createSignal(true)
  const { group, dispose } = createRoot(dispose => ({
    group: createEditorGroup(props, api, { focus() {}, split() {}, selectTab() {} }),
    dispose
  }))
  const loading: EditorPane = { type: 'loading', key: 'pane', message: 'Loading editor…' }
  const ready: EditorPane = { type: 'error', key: 'pane', message: 'Anything but loading' }
  try {
    // As the panes of a group do it: a studio has its own pane, and the shared one is empty.
    group.binding.showPane(null)
    group.binding.showStudios([{ id: tab.id, pane: studioPane, isShown: isStudioShown }])
    flush()
    expect(group.keepsToolbar()).toBe(true)
    showStudioPane(loading)
    flush()
    expect(group.keepsToolbar()).toBe(true)
    showStudioPane(ready)
    flush()
    expect(group.keepsToolbar()).toBe(false)

    // Another tab shows, and the studio waits behind it.
    showStudio(false)
    flush()
    expect(group.keepsToolbar()).toBe(true)
    group.binding.showPane(ready)
    flush()
    expect(group.keepsToolbar()).toBe(false)
  } finally {
    dispose()
  }
})
