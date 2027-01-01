import { editorServices } from '../../test/editorServices'
import { savesText } from '../../test/savedFiles'
import { createProjectLifetime } from '~/utils/projectOperation'
import { createEffect, createMemo, flush } from '@solidjs/signals'
import { whenSettled as settled } from '~/runtime/settled'
import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/protocol'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { createExplorer } from '../../solid/runtime/explorer'
import { createLifetime } from '~/runtime/owner'
import { createIdeDocuments } from '../files/useIdeDocuments'
import { useSidebarRequests } from './useSidebarRequests'
import { useIdeSidebarHost } from './useIdeSidebarHost'

it('clears Explorer unsaved state when a recovered canonical document is saved', async () => {
  const owner = createLifetime()
  const documents = owner.run(createIdeDocuments)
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
  const seen: boolean[] = []
  owner.run(() => {
    const host = useIdeSidebarHost({
      documents,
      requests: useSidebarRequests(() => {}),
      project: () => null,
      projectNow: () => null,
      runtimeKind: () => 'web'
    } as never)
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
  const documents = owner.run(createIdeDocuments)
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  const list = vi.fn(async () => [
    { name: 'BP', path: 'BP', kind: 'directory' as const },
    { name: 'config.json', path: 'config.json', kind: 'file' as const }
  ])
  const explorer = owner.run(() => {
    const host = useIdeSidebarHost({
      project: workspace.project,
      projectNow: workspace.projectNow,
      subscribeProjectChange: workspace.subscribeProjectChange,
      lifetime: createProjectLifetime(workspace, documents),
      runtimeKind: () => 'web',
      documents,
      requests: useSidebarRequests(() => {}),
      activePath: () => null,
      packRoots: () => ({}),
      worldRoots: () => [],
      refreshRevision: () => 0,
      problems: () => new Map(),
      gitStatus: () => null,
      listProjectFiles: () => ['config.json'],
      resolveFileIcon: () => ({ icon: 'i-lucide-file-json' })
    } as never)
    return createExplorer({
      host,
      toast: { add: vi.fn() },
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
  const documents = owner.run(createIdeDocuments)
  const workspace = createTestProjectWorkspace<OpenedProject | null>(null)
  // A browser project has no path on disk, so its files are all that says it is open.
  const seen = owner.run(() => {
    const host = useIdeSidebarHost({
      project: workspace.project,
      projectNow: workspace.projectNow,
      runtimeKind: () => 'web',
      documents,
      requests: useSidebarRequests(() => {})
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
