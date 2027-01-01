// @vitest-environment jsdom
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { mountedGroup, workspaceActions, workspaceDefaults } from '../../../test/editorWorkspace'
import { flushPromises, mountOwner } from '../../../test/owner'
import { createMemo } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace, type SalpEditorWorkspaceView } from './useSalpEditorWorkspace'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'

it('gives every project its own services, before anybody hears that it opened', () => {
  const documents = useIdeWorkspace()
  documents.provideServices(({ project }) => editorServices({ project }))
  expect(documents.resources.services.project).toBeNull()
  const heard = vi.fn(() => documents.resources.services.project)
  documents.subscribeActivation(heard)
  const project = { id: 'next', fs: {} } as OpenedProject
  documents.startProject(project)
  expect(heard).toHaveLastReturnedWith(project)
})

it('reads, saves and publishes a document with the services its editors get', async () => {
  const documents = useIdeWorkspace()
  const path = 'notes.txt'
  const readExternalText = vi.fn(async () => 'saved')
  const saveText = vi.fn(async () => true)
  const publishOverlay = vi.fn()
  // A restored tab can open its document before the workspace binds anything.
  documents.openInBackground({ path: 'early.txt', content: 'early' })
  documents.provideServices(() =>
    editorServices({ readExternalText, saveText: savesText(saveText), publishOverlay })
  )
  const wrapper = mountOwner(() => {
    useSalpEditorWorkspace({ documents, ...workspaceDefaults() }, workspaceActions())
  })
  try {
    const { tab } = documents.open({ path, preview: false })
    const session = documents.tabHost.acquire(tab)
    const document = documents.getResource(path)!
    expect(session.resources).toContain(document)
    await document.flush()
    expect(document.snapshot().source).toBe('saved')
    for (const resource of [document, documents.getResource('early.txt')!]) {
      await resource.commit('edited')
      await resource.save()
      expect(saveText).toHaveBeenLastCalledWith(resource.path, 'edited')
      expect(publishOverlay).toHaveBeenCalledWith(resource.path, expect.anything(), true)
    }
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('flushes the newly focused pane when Save follows focus in the same command', async () => {
  const documents = useIdeWorkspace()
  documents.open({ path: 'first.txt', content: 'first', preview: false })
  const first = documents.groupStore.getFocusedGroupId()
  const second = documents.createGroupBeside(first, 'after')!
  documents.open({ path: 'second.txt', content: 'second', preview: false })
  const secondSource = documents.getResource('second.txt')!
  await secondSource.flush()
  documents.focusGroup(first)
  const props = {
    documents,
    ...workspaceDefaults()
  }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  const firstSelectAll = vi.fn(),
    secondSelectAll = vi.fn()
  const firstFlush = vi.fn(async () => {})
  const secondFlush = vi.fn(async () => {
    await secondSource.commit('pending pane input', { allowInvalid: true })
  })
  view.bindGroup(first, mountedGroup({ flush: firstFlush, selectAll: firstSelectAll }))
  view.bindGroup(second, mountedGroup({ flush: secondFlush, selectAll: secondSelectAll }))
  let savedSource: string | undefined
  const save = vi.spyOn(documents.tabHost, 'save').mockImplementation(async () => {
    savedSource = secondSource.snapshot().source
    return true
  })
  try {
    documents.focusGroup(second)
    view.commands.selectAll()
    expect(secondSelectAll).toHaveBeenCalledOnce()
    expect(firstSelectAll).not.toHaveBeenCalled()
    await view.commands.saveActive()
    expect(secondFlush).toHaveBeenCalledOnce()
    expect(firstFlush).not.toHaveBeenCalled()
    expect(savedSource).toBe('pending pane input')
    expect(save).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('saves pending input in both panes and closes only the requested pane before removal', async () => {
  const documents = useIdeWorkspace()
  const saveText = vi.fn()
  documents.provideServices(() => editorServices({ saveText: savesText(saveText) }))
  const first = documents.open({ path: 'one.txt', content: 'one', preview: false }).tab
  const left = documents.groupStore.getFocusedGroupId()
  const right = documents.createGroupBeside(left, 'after')!
  const second = documents.open({ path: 'two.txt', content: 'two', preview: false }).tab
  const props = { ...workspaceDefaults(), documents }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  const beforeClose = vi.fn(() => {
    expect(documents.groupStore.getTab(first.id)).toBe(first)
  })
  const otherClose = vi.fn()
  const pane = (path: string, close: () => void) => ({
    beforeClose: close,
    flush: async () => {
      await documents.getResource(path)!.commit(`pending ${path}`, { allowInvalid: true })
    }
  })
  view.bindGroup(left, mountedGroup(pane(first.path, beforeClose)))
  view.bindGroup(right, mountedGroup(pane(second.path, otherClose)))
  try {
    expect(documents.groupStore.getFocusedGroupId()).toBe(right)
    await view.commands.saveAll()
    expect(saveText).toHaveBeenCalledWith(first.path, 'pending one.txt')
    expect(saveText).toHaveBeenCalledWith(second.path, 'pending two.txt')
    await view.commands.closeFile(first.id)
    expect(beforeClose).toHaveBeenCalledOnce()
    expect(otherClose).not.toHaveBeenCalled()
    expect(documents.groupStore.getTab(first.id)).toBeUndefined()
    expect(documents.groupStore.getTab(second.id)).toBe(second)
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('saves and closes the pending input of a studio that is hidden behind another tab', async () => {
  const documents = useIdeWorkspace()
  const saveText = vi.fn()
  documents.provideServices(() => editorServices({ saveText: savesText(saveText) }))
  const hidden = documents.open({ path: 'hidden.txt', content: 'one', preview: false }).tab
  documents.open({ path: 'shown.txt', content: 'two', preview: false })
  const props = { ...workspaceDefaults(), documents }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  let typed: string | null = 'first'
  const studio = {
    beforeClose: vi.fn(),
    hasPendingEdits: () => typed !== null,
    async flush() {
      if (typed === null) return
      await documents.getResource(hidden.path)!.commit(typed, { allowInvalid: true })
      typed = null
    }
  }
  const unbind = view.bindGroup(
    documents.groupStore.getFocusedGroupId(),
    mountedGroup({ flush: async () => {} }, new Map([[hidden.id, studio]]))
  )
  try {
    expect(view.commands.hasUnfinishedEditsNow()).toBe(true)
    await view.commands.saveAll()
    expect(saveText).toHaveBeenCalledWith(hidden.path, 'first')
    expect(view.commands.hasUnfinishedEditsNow()).toBe(false)
    typed = 'second'
    await view.commands.flushTab(hidden.id)
    expect(documents.getResource(hidden.path)!.snapshot().source).toBe('second')
    await view.commands.closeFile(hidden.id)
    expect(studio.beforeClose).toHaveBeenCalledOnce()
    typed = 'third'
    unbind()
    expect(view.commands.hasUnfinishedEditsNow()).toBe(false)
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('formats the focused file on Save but not on Save without Formatting', async () => {
  const documents = useIdeWorkspace()
  const { tab } = documents.open({ path: 'a.json', content: '{}', preview: false })
  const file = { document: documents.getResource('a.json')!.document }
  const format = vi.fn(async () => true)
  const props = {
    documents,
    ...workspaceDefaults(),
    lspClient: { documents: new Map([['file:///a.json', file]]), format } as never,
    toFileUri: (path: string) => `file:///${path}`,
    tabSize: 2,
    formatOnSaveJson: true
  }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  const flush = vi.fn(async () => {})
  view.bindGroup(documents.groupStore.getFocusedGroupId(), mountedGroup({ flush }))
  const save = vi.spyOn(documents.tabHost, 'save').mockResolvedValue(true)
  try {
    await view.commands.saveActiveWithoutFormatting()
    expect(flush).toHaveBeenCalledOnce()
    expect(format).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledExactlyOnceWith(tab.id)
    await view.commands.saveActive()
    expect(format).toHaveBeenCalledExactlyOnceWith(file, { tabSize: 2, insertSpaces: false })
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('saves the tab Save was pressed in when another tab is opened meanwhile', async () => {
  const documents = useIdeWorkspace()
  const { tab } = documents.open({ path: 'first.txt', content: 'first', preview: false })
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace({ documents, ...workspaceDefaults() }, workspaceActions())
  })
  const settled = Promise.withResolvers<void>()
  view.bindGroup(
    documents.groupStore.getFocusedGroupId(),
    mountedGroup({ flush: () => settled.promise })
  )
  const save = vi.spyOn(documents.tabHost, 'save').mockResolvedValue(true)
  try {
    const saving = view.commands.saveActive()
    documents.open({ path: 'second.txt', content: 'second', preview: false })
    settled.resolve()
    await saving
    expect(save).toHaveBeenCalledExactlyOnceWith(tab.id)
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('does not redirect a command to another pane while the focused pane has not mounted', async () => {
  const documents = useIdeWorkspace()
  const first = documents.groupStore.getFocusedGroupId()
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(
      {
        documents,
        ...workspaceDefaults()
      },
      workspaceActions()
    )
  })
  const focusEditor = vi.fn()
  view.bindGroup(first, mountedGroup({ focusEditor }))
  try {
    expect(documents.createGroupBeside(first, 'after')).toBeTypeOf('string')
    view.commands.focusEditor()
    expect(focusEditor).not.toHaveBeenCalled()
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('reverts the tab it was asked for, not the one chosen while the answer was on its way', async () => {
  const documents = useIdeWorkspace()
  const open = async (path: string) => {
    documents.open({ path, content: 'saved', preview: false })
    await documents.getResource(path)!.commit('edited', { allowInvalid: true })
  }
  await open('second.txt')
  await open('first.txt')
  const props = { documents, ...workspaceDefaults() }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  const revertShown = vi.fn(async () => true)
  const group = documents.groupStore.getFocusedGroupId()
  view.bindGroup(group, mountedGroup({ revert: revertShown }))
  const reverted = vi.spyOn(documents.tabHost, 'revert').mockResolvedValue(true)
  const [first, second] = ['first.txt', 'second.txt'].map(
    path => documents.tabs().find(tab => tab.path === path)!.id
  )
  try {
    const { revert } = view.commands.captureRevert()!
    documents.setActiveTab(group, second!)
    const discarded = new DiscardedEdits(documents.unsavedWork.filesNow({ paths: ['first.txt'] }))
    expect(await revert(discarded)).toBe(true)
    expect(revertShown).not.toHaveBeenCalled()
    expect(reverted).toHaveBeenCalledExactlyOnceWith(first)
    // The other tab has its own edits.
    expect(await view.commands.captureRevert()!.revert(discarded)).toBe(false)
    const others = new DiscardedEdits(documents.unsavedWork.filesNow('everything'))
    expect(await view.commands.captureRevert()!.revert(others)).toBe(true)
    expect(revertShown).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('reverts nothing if the pane still had an edit that the user has not seen in the question', async () => {
  const documents = useIdeWorkspace()
  documents.open({ path: 'a.txt', content: 'saved', preview: false })
  const resource = documents.getResource('a.txt')!
  await resource.commit('edited', { allowInvalid: true })
  const props = { documents, ...workspaceDefaults() }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  const revert = vi.fn(async () => true)
  const flush = vi.fn(async () => {})
  flush.mockImplementationOnce(async () => void (await resource.commit('typed')))
  view.bindGroup(documents.groupStore.getFocusedGroupId(), mountedGroup({ revert, flush }))
  try {
    const discarded = new DiscardedEdits(documents.unsavedWork.filesNow('everything'))
    expect(await view.commands.captureRevert()!.revert(discarded)).toBe(false)
    expect(revert).not.toHaveBeenCalled()
    expect(resource.snapshot()).toMatchObject({ source: 'typed', dirty: true })
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('enables Revert as soon as the open file has unsaved changes, and for the open file only', async () => {
  const documents = useIdeWorkspace()
  documents.open({ path: 'first.txt', content: 'first', preview: false })
  documents.open({ path: 'second.txt', content: 'second', preview: false })
  let canRevert!: () => boolean
  const wrapper = mountOwner(() => {
    const view = useSalpEditorWorkspace({ documents, ...workspaceDefaults() }, workspaceActions())
    canRevert = createMemo(() => view.commands.canRevertActive())
  })
  try {
    expect(canRevert()).toBe(false)
    await documents.getResource('second.txt')!.commit('edited')
    await flushPromises()
    expect(canRevert()).toBe(true)
    documents.open({ path: 'first.txt', preview: false })
    await flushPromises()
    expect(canRevert()).toBe(false)
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})
