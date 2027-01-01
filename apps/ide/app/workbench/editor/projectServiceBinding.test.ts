import { savesText } from '../../../test/savedFiles'
// @vitest-environment jsdom
import { mountedGroup, workspaceActions, workspaceDefaults } from '../../../test/editorWorkspace'
import { flushPromises, mountOwner } from '../../../test/owner'
import { createMemo, createSignal, untrack } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace, type SalpEditorWorkspaceView } from './useSalpEditorWorkspace'
import { DiscardedEdits } from '~/workbench/resources/discardedEdits'

it('rebinds project services after an activation reset while retired resources retain revoked ports', async () => {
  const documents = useIdeWorkspace()
  const firstRead = vi.fn(async () => 'first')
  const nextRead = vi.fn(async () => 'next')
  const firstParse = vi.fn(async (source: string) => ({ source, owner: 'first' }))
  const nextParse = vi.fn(async (source: string) => ({ source, owner: 'next' }))
  let view!: SalpEditorWorkspaceView
  const props = {
    documents,
    ...workspaceDefaults(),
    projectResourceServices: { readText: firstRead, parseJsonc: firstParse }
  }
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  try {
    const retired = documents.resources.services
    expect(await retired.readText!('same.json')).toBe('first')
    expect(await view.parseSourceJsonc('{}')).toEqual({ source: '{}', owner: 'first' })
    await documents.disposeActivation()
    props.projectResourceServices = { readText: nextRead, parseJsonc: nextParse }
    view.configureActivation()
    const current = documents.resources.services
    expect(current).not.toBe(retired)
    await expect(retired.readText!('same.json')).rejects.toThrow('closed')
    expect(await current.readText!('same.json')).toBe('next')
    await expect(retired.parseJsonc!('{}')).rejects.toThrow('closed')
    expect(await view.parseSourceJsonc('{}')).toEqual({ source: '{}', owner: 'next' })
    expect(firstRead).toHaveBeenCalledOnce()
    expect(nextRead).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})

it('reads, saves and publishes a document with the services its editors get', async () => {
  const documents = useIdeWorkspace()
  const path = 'notes.txt'
  const readExternalText = vi.fn(async () => 'saved')
  const saveText = vi.fn(async () => true)
  const publishOverlay = vi.fn()
  // A restored tab can open its document before the workspace binds anything.
  documents.openInBackground({ path: 'early.txt', content: 'early' })
  const wrapper = mountOwner(() => {
    useSalpEditorWorkspace(
      {
        documents,
        ...workspaceDefaults(),
        projectResourceServices: null,
        readExternalText,
        saveText: savesText(saveText),
        publishOverlay
      },
      workspaceActions()
    )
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
    ...workspaceDefaults(),
    projectResourceServices: null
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
  const first = documents.open({ path: 'one.txt', content: 'one', preview: false }).tab
  const left = documents.groupStore.getFocusedGroupId()
  const right = documents.createGroupBeside(left, 'after')!
  const second = documents.open({ path: 'two.txt', content: 'two', preview: false }).tab
  const props = { ...workspaceDefaults(), documents, projectResourceServices: null }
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
    expect(props.saveText).toHaveBeenCalledWith(
      expect.objectContaining({ path: first.path }),
      'pending one.txt'
    )
    expect(props.saveText).toHaveBeenCalledWith(
      expect.objectContaining({ path: second.path }),
      'pending two.txt'
    )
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
  const hidden = documents.open({ path: 'hidden.txt', content: 'one', preview: false }).tab
  documents.open({ path: 'shown.txt', content: 'two', preview: false })
  const props = { ...workspaceDefaults(), documents, projectResourceServices: null }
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
    mountedGroup({ flush: async () => {} }),
    () => new Map([[hidden.id, studio]])
  )
  try {
    expect(view.commands.hasPendingEdits()).toBe(true)
    await view.commands.saveAll()
    expect(props.saveText).toHaveBeenCalledWith(
      expect.objectContaining({ path: hidden.path }),
      'first'
    )
    expect(view.commands.hasPendingEdits()).toBe(false)
    typed = 'second'
    await view.commands.flushTab(hidden.id)
    expect(documents.getResource(hidden.path)!.snapshot().source).toBe('second')
    await view.commands.closeFile(hidden.id)
    expect(studio.beforeClose).toHaveBeenCalledOnce()
    typed = 'third'
    unbind()
    expect(view.commands.hasPendingEdits()).toBe(false)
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
    formatOnSaveJson: true,
    projectResourceServices: null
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
    view = useSalpEditorWorkspace(
      { documents, ...workspaceDefaults(), projectResourceServices: null },
      workspaceActions()
    )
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
        ...workspaceDefaults(),
        projectResourceServices: null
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

it('serves and saves the next project when it opens while the workspace mounts, as after a switch', async () => {
  const documents = useIdeWorkspace()
  const [project, setProject] = createSignal<{ id: string; fs: object } | null>(null)
  const [shown, setShown] = createSignal(false)
  const services = createMemo(() => {
    const authoredProject = project()
    return authoredProject && { authoredProject, readText: async () => authoredProject.id }
  })
  const input = {
    documents,
    ...workspaceDefaults(),
    get projectResourceServices() {
      return services()
    },
    get editorContexts() {
      return { model: project() }
    }
  }
  const next = { id: 'next', fs: {} }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    createMemo(() => {
      if (shown()) view = untrack(() => useSalpEditorWorkspace(input, workspaceActions()))
    })
  })
  try {
    setShown(true)
    setProject(next)
    await flushPromises()
    const bound = documents.resources.services
    expect(bound.getContext!('model')).toEqual(next)
    expect(bound.authoredProject).toEqual(next)
    expect(await bound.readText!('BP/entities/bee.json')).toBe('next')

    const path = 'BP/entities/bee.json'
    documents.open({ path, content: '{}', preview: false })
    await documents.getResource(path)!.commit('{"edited":true}')
    await view.commands.saveActive({ format: false })
    expect(input.saveText).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path }),
      '{"edited":true}'
    )
    expect(documents.getResource(path)!.snapshot().dirty).toBe(false)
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
  const props = { documents, ...workspaceDefaults(), projectResourceServices: null }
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
    const revert = view.commands.captureRevert()!
    documents.setActiveTab(group, second!)
    const discarded = new DiscardedEdits(documents.unsavedWithinNow())
    expect(await revert(discarded)).toBe(true)
    expect(revertShown).not.toHaveBeenCalled()
    expect(reverted).toHaveBeenCalledExactlyOnceWith(first)
    expect(await view.commands.captureRevert()!(discarded)).toBe(true)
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
  const props = { documents, ...workspaceDefaults(), projectResourceServices: null }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, workspaceActions())
  })
  const revert = vi.fn(async () => true)
  const flush = vi.fn(async () => {})
  flush.mockImplementationOnce(async () => void (await resource.commit('typed')))
  view.bindGroup(documents.groupStore.getFocusedGroupId(), mountedGroup({ revert, flush }))
  try {
    const discarded = new DiscardedEdits(documents.unsavedWithinNow())
    expect(await view.commands.captureRevert()!(discarded)).toBe(false)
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
    const view = useSalpEditorWorkspace(
      { documents, ...workspaceDefaults(), projectResourceServices: null },
      workspaceActions()
    )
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
