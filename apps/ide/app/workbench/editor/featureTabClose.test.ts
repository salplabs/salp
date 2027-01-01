// @vitest-environment jsdom
import { workspaceActions, workspaceDefaults } from '../../../test/editorWorkspace'
import { mountOwner } from '../../../test/owner'

import { expect, it } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace, type SalpEditorWorkspaceView } from './useSalpEditorWorkspace'

it('guards every retained dirty member before a logical feature tab closes and deduplicates bulk requests', async () => {
  const documents = useIdeWorkspace()
  const first = documents.open({ path: 'a.json', content: '{}', preview: false }).tab
  await documents.tabGroups.switchMember(
    first.id,
    () => documents.open({ path: 'b.json', content: '{}', preview: false }).tab.id
  )
  const child = (documents.groupStore.getActiveTab() ?? null)!
  await documents.getResource(first.path)!.commit('{"draft":true}')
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
    view.onRequestClose(child.id)
    expect(actions.requestCloseMany).toHaveBeenCalledOnce()
    const members = actions.requestCloseMany.mock.calls[0]![0]
    expect(members).toEqual([
      expect.objectContaining({ id: first.id, path: 'a.json', dirty: true }),
      expect.objectContaining({ id: child.id, path: 'b.json', dirty: false })
    ])
    expect(documents.snapshot().tabs).toHaveLength(2)
    actions.requestCloseMany.mockClear()
    view.onRequestCloseMany([child.id, first.id])
    expect(actions.requestCloseMany).toHaveBeenCalledWith(members)
    actions.requestCloseMany.mockClear()
    documents.tabGroups.toggleExpanded(documents.tabGroups.groupForTab(child.id)!.id)
    view.onRequestClose(child.id)
    expect(actions.requestClose).toHaveBeenCalledWith(
      expect.objectContaining({ id: child.id, dirty: false })
    )
    expect(actions.requestCloseMany).not.toHaveBeenCalled()
  } finally {
    wrapper.unmount()
    await documents.clear()
  }
})
