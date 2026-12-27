// @vitest-environment jsdom
import { workspaceDefaults } from '../../../test/editorWorkspace'
import { mountOwner } from '../../../test/owner'

import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace, type SalpEditorWorkspaceView } from './useSalpEditorWorkspace'

it('guards every retained dirty member before a logical feature tab closes and deduplicates bulk requests', async () => {
  const documents = useIdeWorkspace()
  const first = documents.open({ path: 'a.json', content: '{}', preview: false }).tab
  await documents.featureTabs.switchMember(
    first.id,
    () => documents.open({ path: 'b.json', content: '{}', preview: false }).tab.id
  )
  const child = (documents.groupStore.getActiveTab() ?? null)!
  await documents.getResource(first.path)!.commit('{"draft":true}')
  let view!: SalpEditorWorkspaceView
  const emit = vi.fn()
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(
      {
        documents,
        ...workspaceDefaults(),
        projectResourceServices: null
      },
      emit
    )
  })
  try {
    const payload = { tabId: child.id, path: child.path, dirty: false, documentId: '' }
    view.onRequestClose(payload)
    const members = emit.mock.calls.find(([event]) => event === 'request-close-many')![1]
    expect(members).toEqual([
      expect.objectContaining({ id: first.id, path: 'a.json', dirty: true }),
      expect.objectContaining({ id: child.id, path: 'b.json', dirty: false })
    ])
    expect(documents.snapshot().tabs).toHaveLength(2)
    emit.mockClear()
    view.onRequestCloseMany([payload, { ...payload, tabId: first.id }])
    expect(emit).toHaveBeenCalledWith('request-close-many', members)
    emit.mockClear()
    documents.tabGroups.toggleExpanded(documents.tabGroups.groupForTab(child.id)!.id)
    view.onRequestClose(payload)
    expect(emit).toHaveBeenCalledWith(
      'request-close',
      expect.objectContaining({ id: child.id, dirty: false })
    )
    expect(emit).not.toHaveBeenCalledWith('request-close-many', expect.anything())
  } finally {
    wrapper.unmount()
    await documents.clear()
  }
})
