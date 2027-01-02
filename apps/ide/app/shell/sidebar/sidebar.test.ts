import { editorServices } from '../../../test/editorServices'
import { savesText } from '../../../test/savedFiles'
import { createSignal, createEffect, createMemo, flush } from '@solidjs/signals'
import { whenSettled as settled } from '~/shared/settled'
import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
import { createExplorer } from '~/workbench/explorer/explorer'
import { createLifetime } from '~/shared/owner'
import { createWorkspaceDocuments } from '../../../test/workspace'
import { testSidebar } from './testSidebar'

it('clears Explorer unsaved state when a recovered canonical document is saved', async () => {
  const owner = createLifetime()
  const documents = owner.run(createWorkspaceDocuments)
  documents.resources.bindServices(
    editorServices({
      saveText: savesText(async () => {}),
      readExternalText: async () => 'original'
    })
  )
  const { tab } = documents.open({ path: 'note.txt', content: 'original', preview: false })
  const resource = documents.getResource('note.txt')!
  await resource.flush()
  await resource.restoreDraft('recovered text', 'original', 'original')
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  const seen: boolean[] = []
  owner.run(() => {
    const host = testSidebar(documents, workspace).explorer
    createEffect(
      () => host.openEditors.find(editor => editor.tabId === tab.id)?.dirty,
      dirty => {
        if (dirty !== undefined) seen.push(dirty)
      }
    )
  })
  await settled()
  expect(seen.at(-1)).toBe(true)
  await resource.save()
  await settled()
  expect(resource.snapshot().dirty).toBe(false)
  expect(documents.tabHost.isDirtyNow(tab.id)).toBe(false)
  expect(seen).toEqual([true, false])
  await documents.dispose()
  owner.dispose()
})

it('initializes Explorer when a new project publishes without replacing the document activation', async () => {
  const owner = createLifetime()
  const documents = owner.run(createWorkspaceDocuments)
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  const list = vi.fn(async () => [
    { name: 'BP', path: 'BP', kind: 'directory' as const },
    { name: 'config.json', path: 'config.json', kind: 'file' as const }
  ])
  const explorer = owner.run(() => {
    const host = testSidebar(documents, workspace).explorer
    return createExplorer({
      host,
      toast: { add: vi.fn() },
      subscribeMoves: documents.subscribeMoves,
      clipboardStore: documents.explorerClipboard,
      ownerRevision: documents.activationRevision
    })
  })
  try {
    await settled()
    expect(explorer.rows()).toEqual([])
    const { controller } = documents
    workspace.select({
      id: 'new-project',
      name: 'Created project',
      fs: { list }
    } as unknown as OpenedProject)
    await vi.waitFor(() =>
      expect(explorer.rows().map(row => row.key)).toEqual(['BP', 'config.json'])
    )
    expect(list).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledWith('')
    expect(documents.controller).toBe(controller)
  } finally {
    owner.dispose()
    await documents.dispose()
  }
})

it('tells whoever reads the project files that a project opened', async () => {
  const owner = createLifetime()
  const documents = owner.run(createWorkspaceDocuments)
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  // A browser project has no path on disk, so its files are all that says it is open.
  const seen = owner.run(() => {
    const host = testSidebar(documents, workspace).explorer
    return { open: createMemo(() => !!host.fs), key: createMemo(() => host.projectKey) }
  })
  try {
    flush()
    expect([seen.open(), seen.key()]).toEqual([false, undefined])
    workspace.select({ id: 'depths', name: 'Depths', fs: {} } as unknown as OpenedProject)
    flush()
    expect([seen.open(), seen.key()]).toEqual([true, 'depths'])
  } finally {
    owner.dispose()
    await documents.dispose()
  }
})

it('shows a burst of file list changes from outside the Explorer in one read', async () => {
  const owner = createLifetime()
  const documents = owner.run(createWorkspaceDocuments)
  const [revision, setRevision] = createSignal(0)
  const list = vi.fn(async () => [{ name: 'old', path: 'old', kind: 'file' as const }])
  const workspace = createTestProjectWorkspace({
    id: 'project',
    fs: { list }
  } as unknown as OpenedProject)
  const explorer = owner.run(() =>
    createExplorer({
      host: testSidebar(documents, workspace, {}, revision).explorer,
      toast: { add: vi.fn() },
      subscribeMoves: documents.subscribeMoves,
      clipboardStore: documents.explorerClipboard,
      ownerRevision: documents.activationRevision
    })
  )
  try {
    await vi.waitFor(() => expect(explorer.rows().map(row => row.key)).toEqual(['old']))
    list.mockResolvedValue([{ name: 'new', path: 'new', kind: 'file' }])
    setRevision(1)
    await settled()
    setRevision(2)
    await vi.waitFor(() => expect(explorer.rows().map(row => row.key)).toEqual(['new']))
    expect(list).toHaveBeenCalledTimes(2)
  } finally {
    owner.dispose()
    await documents.dispose()
  }
})
