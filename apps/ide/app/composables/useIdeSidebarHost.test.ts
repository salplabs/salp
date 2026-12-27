import { createEffect, createMemo, flush } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salpland/ide-runtime/protocol'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { useWorkbenchExplorer } from '../../solid/runtime/explorerBridge'
import { createLifetime } from '~/runtime/owner'
import { createIdeDocuments } from './useIdeDocuments'
import { useIdeSidebarHost } from './useIdeSidebarHost'

it('clears Explorer unsaved state when a recovered canonical document is saved', async () => {
  const owner = createLifetime()
  const documents = owner.run(createIdeDocuments)
  documents.configureDocuments({
    saveText: async () => {},
    readExternalText: async () => 'original'
  })
  const { tab } = documents.open({ path: 'note.txt', content: 'original', preview: false })
  const resource = documents.getResource('note.txt')!
  await resource.flush()
  await resource.restoreDraft('recovered text', 'original', 'original')
  const seen: boolean[] = []
  owner.run(() => {
    const sidebar = useIdeSidebarHost({
      documents,
      project: () => null,
      runtimeKind: () => 'web'
    } as never)
    createEffect(
      () => sidebar.host.openEditors.find(editor => editor.tabId === tab.id)?.dirty,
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
  expect(documents.tabHost.isDirty(tab.id)).toBe(false)
  expect(seen).toEqual([true, false])
  await documents.dispose()
  owner.dispose()
})

it('initializes Explorer when a new project publishes without replacing the document activation', async () => {
  const owner = createLifetime()
  const documents = owner.run(createIdeDocuments)
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  const list = vi.fn(async () => [
    { name: 'BP', path: 'BP', kind: 'directory' as const },
    { name: 'config.json', path: 'config.json', kind: 'file' as const }
  ])
  const bridge = owner.run(() => {
    const { host } = useIdeSidebarHost({
      project: workspace.project,
      currentProject: workspace.currentProject,
      subscribeProjectChange: workspace.subscribeProjectChange,
      runtimeKind: () => 'web',
      documents,
      activePath: () => null,
      packRoots: () => ({}),
      worldRoots: () => [],
      refreshRevision: () => 0,
      problems: () => new Map(),
      gitStatus: () => null,
      listProjectFiles: () => ['config.json'],
      resolveFileIcon: () => ({ icon: 'i-lucide-file-json' })
    } as never)
    return useWorkbenchExplorer({
      host,
      toast: { add: vi.fn() },
      ownerRevision: documents.activationRevision
    })
  })
  try {
    await settled()
    expect(bridge.snapshot().rows).toEqual([])
    const activation = documents.controller.revision
    workspace.select({
      id: 'new-project',
      name: 'Created project',
      fs: { list }
    } as unknown as OpenedProject)
    await vi.waitFor(() =>
      expect(bridge.snapshot().rows.map(row => row.key)).toEqual(['BP', 'config.json'])
    )
    expect(list).toHaveBeenCalledOnce()
    expect(list).toHaveBeenCalledWith('')
    expect(documents.controller.revision).toBe(activation)
  } finally {
    owner.dispose()
    await documents.dispose()
  }
})

it('tells whoever reads the project files that a project opened', async () => {
  const owner = createLifetime()
  const documents = owner.run(createIdeDocuments)
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  // A browser project has no path on disk, so its files are all that says it is open.
  const seen = owner.run(() => {
    const { host } = useIdeSidebarHost({
      project: workspace.project,
      currentProject: workspace.currentProject,
      runtimeKind: () => 'web',
      documents
    } as never)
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
