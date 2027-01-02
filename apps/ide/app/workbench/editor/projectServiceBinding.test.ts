// @vitest-environment jsdom
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { mountedGroup, workspaceActions, workspaceDefaults } from '../../../test/editorWorkspace'
import { flushPromises, mountOwner } from '../../../test/owner'
import { createMemo } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { useWorkspace } from '../../../test/workspace'
import { createEditorCommands } from './editorCommands'
import { useSalpEditorWorkspace } from './useSalpEditorWorkspace'
import { createEditorFiles } from '~/files/editorFiles'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'

it('gives every project its own services, before anybody hears that it opened', () => {
  const documents = useWorkspace()
  documents.provideServices(({ project }) => editorServices({ project }))
  expect(documents.resources.services.project).toBeNull()
  const heard = vi.fn(() => documents.resources.services.project)
  documents.subscribeActivation(heard)
  const project = { id: 'next', fs: {} } as OpenedProject
  documents.startProject(project)
  expect(heard).toHaveLastReturnedWith(project)
})

it('reads, saves and publishes a document with the services its editors get', async () => {
  const documents = useWorkspace()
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
  const documents = useWorkspace()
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
  const view = createEditorCommands(documents)
  const wrapper = mountOwner(() => {
    useSalpEditorWorkspace(props, workspaceActions())
  })
  const commands = createEditorFiles(props)
  const firstSelectAll = vi.fn(),
    secondSelectAll = vi.fn()
  const firstFlush = vi.fn(async () => {})
  const secondFlush = vi.fn(async () => {
    await secondSource.commit('pending pane input', { allowInvalid: true })
  })
  documents.tabHost.connectPane(documents.groupStore.getActiveTab(first)!.id, () => ({
    flush: firstFlush
  }))
  documents.tabHost.connectPane(documents.groupStore.getActiveTab(second)!.id, () => ({
    flush: secondFlush
  }))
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
    await commands.saveActive()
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
  const documents = useWorkspace()
  const saveText = vi.fn()
  documents.provideServices(() => editorServices({ saveText: savesText(saveText) }))
  const first = documents.open({ path: 'one.txt', content: 'one', preview: false }).tab
  const left = documents.groupStore.getFocusedGroupId()
  const right = documents.createGroupBeside(left, 'after')!
  const second = documents.open({ path: 'two.txt', content: 'two', preview: false }).tab
  const props = { ...workspaceDefaults(), documents }
  const commands = createEditorFiles(props)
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
  documents.tabHost.connectPane(first.id, () => pane(first.path, beforeClose))
  documents.tabHost.connectPane(second.id, () => pane(second.path, otherClose))
  try {
    expect(documents.groupStore.getFocusedGroupId()).toBe(right)
    await commands.saveAll()
    expect(saveText).toHaveBeenCalledWith(first.path, 'pending one.txt')
    expect(saveText).toHaveBeenCalledWith(second.path, 'pending two.txt')
    await commands.closeFile(first.id)
    expect(beforeClose).toHaveBeenCalledOnce()
    expect(otherClose).not.toHaveBeenCalled()
    expect(documents.groupStore.getTab(first.id)).toBeUndefined()
    expect(documents.groupStore.getTab(second.id)).toBe(second)
  } finally {
    await documents.disposeActivation()
  }
})

it('saves and closes the pending input of a studio that is hidden behind another tab', async () => {
  const documents = useWorkspace()
  const saveText = vi.fn()
  documents.provideServices(() => editorServices({ saveText: savesText(saveText) }))
  const hidden = documents.open({ path: 'hidden.txt', content: 'one', preview: false }).tab
  documents.open({ path: 'shown.txt', content: 'two', preview: false })
  const props = { ...workspaceDefaults(), documents }
  const commands = createEditorFiles(props)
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
  const unbind = documents.tabHost.connectPane(hidden.id, () => studio)
  try {
    expect(commands.hasUnfinishedEditsNow()).toBe(true)
    await commands.saveAll()
    expect(saveText).toHaveBeenCalledWith(hidden.path, 'first')
    expect(commands.hasUnfinishedEditsNow()).toBe(false)
    typed = 'second'
    await commands.flushTab(hidden.id)
    expect(documents.getResource(hidden.path)!.snapshot().source).toBe('second')
    await commands.closeFile(hidden.id)
    expect(studio.beforeClose).toHaveBeenCalledOnce()
    typed = 'third'
    unbind()
    expect(commands.hasUnfinishedEditsNow()).toBe(false)
  } finally {
    await documents.disposeActivation()
  }
})

it('formats the focused file on Save but not on Save without Formatting', async () => {
  const documents = useWorkspace()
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
  const commands = createEditorFiles(props)
  const flush = vi.fn(async () => {})
  documents.tabHost.connectPane(tab.id, () => ({ flush }))
  const save = vi.spyOn(documents.tabHost, 'save').mockResolvedValue(true)
  try {
    await commands.saveActiveWithoutFormatting()
    expect(flush).toHaveBeenCalledOnce()
    expect(format).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledExactlyOnceWith(tab.id)
    await commands.saveActive()
    expect(format).toHaveBeenCalledExactlyOnceWith(file, { tabSize: 2, insertSpaces: false })
    expect(save).toHaveBeenCalledTimes(2)
  } finally {
    await documents.disposeActivation()
  }
})

it('saves the tab Save was pressed in when another tab is opened meanwhile', async () => {
  const documents = useWorkspace()
  const { tab } = documents.open({ path: 'first.txt', content: 'first', preview: false })
  const commands = createEditorFiles({ documents, ...workspaceDefaults() })
  const settled = Promise.withResolvers<void>()
  documents.tabHost.connectPane(tab.id, () => ({ flush: () => settled.promise }))
  const save = vi.spyOn(documents.tabHost, 'save').mockResolvedValue(true)
  try {
    const saving = commands.saveActive()
    documents.open({ path: 'second.txt', content: 'second', preview: false })
    settled.resolve()
    await saving
    expect(save).toHaveBeenCalledExactlyOnceWith(tab.id)
  } finally {
    await documents.disposeActivation()
  }
})

it('leaves a replacement editor alone when a reveal was pending in the old view', async () => {
  const documents = useWorkspace()
  const path = 'notes.txt'
  documents.open({ path, content: 'hello' })
  const { commands, bindGroup } = createEditorCommands(documents)
  const id = documents.groupStore.getFocusedGroupId()
  const release = bindGroup(id, mountedGroup({}))
  const pending = commands.revealPath(path, 1, 2)
  const revealPosition = vi.fn()
  const focusEditor = vi.fn()
  const detach = bindGroup(id, mountedGroup({ revealPosition, focusEditor }))
  release()
  try {
    await pending
    expect(revealPosition).not.toHaveBeenCalled()
    commands.focusEditor()
    expect(focusEditor).toHaveBeenCalledOnce()
  } finally {
    detach()
    await documents.disposeActivation()
  }
})

it('does not redirect a command to another pane while the focused pane has not mounted', async () => {
  const documents = useWorkspace()
  const first = documents.groupStore.getFocusedGroupId()
  const view = createEditorCommands(documents)
  const wrapper = mountOwner(() => {
    useSalpEditorWorkspace(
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
  const documents = useWorkspace()
  const open = async (path: string) => {
    documents.open({ path, content: 'saved', preview: false })
    await documents.getResource(path)!.commit('edited', { allowInvalid: true })
  }
  await open('second.txt')
  await open('first.txt')
  const props = { documents, ...workspaceDefaults() }
  const commands = createEditorFiles(props)
  const revertShown = vi.fn(async () => true)
  const group = documents.groupStore.getFocusedGroupId()
  for (const tab of documents.groupStore.listTabs())
    documents.tabHost.connectPane(tab.id, () =>
      documents.groupStore.getActiveTab() === tab ? { revert: revertShown } : null
    )
  const reverted = vi.spyOn(documents.tabHost, 'revert').mockResolvedValue(true)
  const [first, second] = ['first.txt', 'second.txt'].map(
    path => documents.tabs().find(tab => tab.path === path)!.id
  )
  try {
    const { revert } = commands.captureRevert()!
    documents.setActiveTab(group, second!)
    const discarded = new DiscardedEdits(documents.unsavedWork.filesNow({ paths: ['first.txt'] }))
    expect(await revert(discarded)).toBe(true)
    expect(revertShown).not.toHaveBeenCalled()
    expect(reverted).toHaveBeenCalledExactlyOnceWith(first)
    // The other tab has its own edits.
    expect(await commands.captureRevert()!.revert(discarded)).toBe(false)
    const others = new DiscardedEdits(documents.unsavedWork.filesNow('everything'))
    expect(await commands.captureRevert()!.revert(others)).toBe(true)
    expect(revertShown).toHaveBeenCalledOnce()
  } finally {
    await documents.disposeActivation()
  }
})

it('reverts nothing if the pane still had an edit that the user has not seen in the question', async () => {
  const documents = useWorkspace()
  documents.open({ path: 'a.txt', content: 'saved', preview: false })
  const resource = documents.getResource('a.txt')!
  await resource.commit('edited', { allowInvalid: true })
  const props = { documents, ...workspaceDefaults() }
  const commands = createEditorFiles(props)
  const revert = vi.fn(async () => true)
  const flush = vi.fn(async () => {})
  flush.mockImplementationOnce(async () => void (await resource.commit('typed')))
  documents.tabHost.connectPane(documents.groupStore.getActiveTab()!.id, () => ({ revert, flush }))
  try {
    const discarded = new DiscardedEdits(documents.unsavedWork.filesNow('everything'))
    expect(await commands.captureRevert()!.revert(discarded)).toBe(false)
    expect(revert).not.toHaveBeenCalled()
    expect(resource.snapshot()).toMatchObject({ source: 'typed', dirty: true })
  } finally {
    await documents.disposeActivation()
  }
})

it('enables Revert as soon as the open file has unsaved changes, and for the open file only', async () => {
  const documents = useWorkspace()
  documents.open({ path: 'first.txt', content: 'first', preview: false })
  documents.open({ path: 'second.txt', content: 'second', preview: false })
  let canRevert!: () => boolean
  const wrapper = mountOwner(() => {
    const commands = createEditorFiles({ documents, ...workspaceDefaults() })
    canRevert = createMemo(() => commands.canRevertActive())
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
