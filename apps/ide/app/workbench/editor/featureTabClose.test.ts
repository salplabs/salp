// @vitest-environment jsdom
import { workspaceActions, workspaceDefaults } from '../../../test/editorWorkspace'
import { mountOwner } from '../../../test/owner'

import { expect, it } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace, type SalpEditorWorkspaceView } from './useSalpEditorWorkspace'

it('closes every member of a collapsed feature tab, each of them once', async () => {
  const documents = useIdeWorkspace()
  const first = documents.open({ path: 'a.json', content: '{}', preview: false }).tab
  await documents.tabGroups.switchMember(
    first.id,
    () => documents.open({ path: 'b.json', content: '{}', preview: false }).tab.id
  )
  const child = (documents.groupStore.getActiveTab() ?? null)!
  let view!: SalpEditorWorkspaceView
  const actions = workspaceActions()
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(
      {
        documents,
        ...workspaceDefaults(),
        projectResourceServices: null
      },
      actions
    )
  })
  try {
    view.requestClose([child.id])
    expect(actions.requestClose).toHaveBeenLastCalledWith([first.id, child.id])
    expect(documents.snapshot().tabs).toHaveLength(2)
    view.requestClose([child.id, first.id])
    expect(actions.requestClose).toHaveBeenLastCalledWith([first.id, child.id])
    documents.tabGroups.toggleExpanded(documents.tabGroups.groupForTab(child.id)!.id)
    view.requestClose([child.id])
    expect(actions.requestClose).toHaveBeenLastCalledWith([child.id])
    expect(actions.requestClose).toHaveBeenCalledTimes(3)
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})
