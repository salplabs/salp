// @vitest-environment jsdom
import { workspaceDefaults } from '../../../test/editorWorkspace'
import { flushPromises, mountOwner } from '../../../test/owner'
import { createMemo, createSignal, untrack } from '@solidjs/signals'
import { expect, it, vi } from 'vitest'
import { useIdeWorkspace } from './useIdeWorkspace'
import { useSalpEditorWorkspace, type SalpEditorWorkspaceView } from './useSalpEditorWorkspace'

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
    view = useSalpEditorWorkspace(props, vi.fn())
  })
  try {
    const retired = documents.tabHost.services
    expect(await retired.readText!('same.json')).toBe('first')
    expect(await view.parseSourceJsonc('{}')).toEqual({ source: '{}', owner: 'first' })
    await documents.disposeActivation()
    props.projectResourceServices = { readText: nextRead, parseJsonc: nextParse }
    view.configureActivation()
    const current = documents.tabHost.services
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

it('routes split eligibility through the current workspace after its store is replaced', async () => {
  const first = useIdeWorkspace()
  const next = useIdeWorkspace()
  const firstSplit = vi.spyOn(first, 'canSplitTabBeside').mockReturnValue(false)
  const nextSplit = vi.spyOn(next, 'canSplitTabBeside').mockReturnValue(true)
  const props = {
    documents: first,
    ...workspaceDefaults(),
    projectResourceServices: null
  }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, vi.fn())
  })
  try {
    expect(view.canSplitTab('tab', 'group')).toBe(false)
    props.documents = next
    expect(view.canSplitTab('tab', 'group')).toBe(true)
    expect(firstSplit).toHaveBeenCalledOnce()
    expect(nextSplit).toHaveBeenCalledExactlyOnceWith('tab', 'group')
  } finally {
    wrapper.unmount()
    await Promise.all([first.disposeActivation(), next.disposeActivation()])
  }
})

it('configures replacement tab hosts before any new session can acquire its services', async () => {
  const first = useIdeWorkspace()
  const next = useIdeWorkspace()
  const last = useIdeWorkspace()
  const readText = vi.fn(async () => 'current source')
  const props = {
    documents: first,
    ...workspaceDefaults(),
    projectResourceServices: { readText }
  }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, vi.fn())
  })
  try {
    const retired = first.tabHost.services
    props.documents = next
    view.configureActivation()
    const current = next.tabHost.services
    expect(current.readText).toBeTypeOf('function')
    expect(await current.readText!('source.txt')).toBe('current source')
    await expect(retired.readText!('source.txt')).rejects.toThrow('closed')

    props.documents = last
    view.configureActivation()
    expect(await last.tabHost.services.readText!('source.txt')).toBe('current source')
    await expect(current.readText!('source.txt')).rejects.toThrow('closed')
    const save = vi.spyOn(last.tabHost, 'save').mockResolvedValue(true)
    expect(await view.__exposed.saveTab('current-tab')).toBe(true)
    expect(save).toHaveBeenCalledExactlyOnceWith('current-tab')
  } finally {
    wrapper.unmount()
    await Promise.all([
      first.disposeActivation(),
      next.disposeActivation(),
      last.disposeActivation()
    ])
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
    view = useSalpEditorWorkspace(props, vi.fn())
  })
  const firstSelectAll = vi.fn(),
    secondSelectAll = vi.fn()
  const firstFlush = vi.fn(async () => {})
  const secondFlush = vi.fn(async () => {
    await secondSource.commitSource('pending pane input')
  })
  view.setGroupRef(0, { getEditor: () => null, flush: firstFlush, selectAll: firstSelectAll })
  view.setGroupRef(1, { getEditor: () => null, flush: secondFlush, selectAll: secondSelectAll })
  let savedSource: string | undefined
  const save = vi.spyOn(documents.tabHost, 'save').mockImplementation(async () => {
    savedSource = secondSource.snapshot().source
    return true
  })
  try {
    documents.focusGroup(second)
    view.__exposed.selectAll()
    expect(secondSelectAll).toHaveBeenCalledOnce()
    expect(firstSelectAll).not.toHaveBeenCalled()
    await view.__exposed.saveActive()
    expect(secondFlush).toHaveBeenCalledOnce()
    expect(firstFlush).not.toHaveBeenCalled()
    expect(savedSource).toBe('pending pane input')
    expect(save).toHaveBeenCalledOnce()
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
    view = useSalpEditorWorkspace(props, vi.fn())
  })
  const flush = vi.fn(async () => {})
  view.setGroupRef(0, { getEditor: () => null, flush })
  const save = vi.spyOn(documents.tabHost, 'save').mockResolvedValue(true)
  try {
    await view.__exposed.saveActiveWithoutFormatting()
    expect(flush).toHaveBeenCalledOnce()
    expect(format).not.toHaveBeenCalled()
    expect(save).toHaveBeenCalledExactlyOnceWith(tab.id)
    await view.__exposed.saveActive()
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
      vi.fn()
    )
  })
  const settled = Promise.withResolvers<void>()
  view.setGroupRef(0, { getEditor: () => null, flush: () => settled.promise })
  const save = vi.spyOn(documents.tabHost, 'save').mockResolvedValue(true)
  try {
    const saving = view.__exposed.saveActive()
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
      vi.fn()
    )
  })
  const focusEditor = vi.fn()
  view.setGroupRef(0, { getEditor: () => ({ focusEditor }) })
  try {
    expect(documents.createGroupBeside(first, 'after')).toBeTypeOf('string')
    view.__exposed.focusEditor()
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
      if (shown()) view = untrack(() => useSalpEditorWorkspace(input, vi.fn()))
    })
  })
  try {
    setShown(true)
    setProject(next)
    await flushPromises()
    const bound = documents.tabHost.services
    expect(bound.getContext!('model')).toEqual(next)
    expect(bound.authoredProject).toEqual(next)
    expect(await bound.readText!('BP/entities/bee.json')).toBe('next')

    const path = 'BP/entities/bee.json'
    documents.open({ path, content: '{}', preview: false })
    await documents.getResource(path)!.commit('{"edited":true}')
    await view.__exposed.saveActive({ format: false })
    expect(input.saveText).toHaveBeenCalledExactlyOnceWith(path, '{"edited":true}')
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
    await documents.getResource(path)!.commitSource('edited')
  }
  await open('second.txt')
  await open('first.txt')
  const props = { documents, ...workspaceDefaults(), projectResourceServices: null }
  let view!: SalpEditorWorkspaceView
  const wrapper = mountOwner(() => {
    view = useSalpEditorWorkspace(props, vi.fn())
  })
  const revertShown = vi.fn(async () => true)
  view.setGroupRef(0, { getEditor: () => ({ revert: revertShown }) })
  const reverted = vi.spyOn(documents.tabHost, 'revert').mockResolvedValue(true)
  const [first, second] = ['first.txt', 'second.txt'].map(
    path => documents.tabs().find(tab => tab.path === path)!.id
  )
  try {
    const revert = view.__exposed.captureRevert()!
    documents.setActiveTab(documents.groupStore.getFocusedGroupId(), second!)
    await revert()
    expect(revertShown).not.toHaveBeenCalled()
    expect(reverted).toHaveBeenCalledExactlyOnceWith(first)
    await view.__exposed.captureRevert()!()
    expect(revertShown).toHaveBeenCalledOnce()
  } finally {
    wrapper.unmount()
    await documents.disposeActivation()
  }
})
