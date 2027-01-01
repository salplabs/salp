import { editorServices } from '../../../test/editorServices'
import { createTestProjectWorkspace } from '../../../test/projectWorkspace'
// @vitest-environment jsdom
import { createLifetime } from '~/shared/owner'
import { onCleanup } from '@solidjs/signals'
import { memoryRecoveryStore } from '../../../test/recoveryStore'
import { mountOwner, flushPromises } from '../../../test/owner'

import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createIdeDocuments } from '~/files/useIdeDocuments'
import { useWorkspaceRecovery } from './useWorkspaceRecovery'
import { editorCatalog } from '~/workbench/editor/editorCatalog'

it('preserves the last durable drafts when child teardown races a queued checkpoint', async () => {
  const documents = createIdeDocuments()
  documents.tabHost.configureRegistry(editorCatalog())
  const readText = async () => 'original project source'
  documents.resources.bindServices(editorServices({ readText, readExternalText: readText }))
  const workspace = createTestProjectWorkspace({
    id: 'project',
    origin: 'native',
    locationKey: '/project',
    fs: { readText }
  } as unknown as OpenedProject)
  const store = memoryRecoveryStore()
  let blockFlush = false
  let finishFlush!: () => void
  let startFlush!: () => void
  const started = new Promise<void>(resolve => {
    startFlush = resolve
  })
  const gate = new Promise<void>(resolve => {
    finishFlush = resolve
  })
  let recovery!: ReturnType<typeof useWorkspaceRecovery>
  window.addEventListener('pagehide', () => wrapper.unmount(), { once: true })
  const wrapper = mountOwner(() => {
    recovery = useWorkspaceRecovery({
      documents,
      workspace,
      publishBinary: vi.fn(),
      report: vi.fn(),
      store
    })
    const child = createLifetime()
    child.run(() => onCleanup(() => documents.resources.clear()))
  })
  try {
    await recovery.open(workspace.projectNow())
    const { tab } = documents.open({ path: 'source.ts', content: await readText(), preview: false })
    documents.tabHost.connectPane(tab.id, () => ({
      hasPendingEdits: () => blockFlush,
      flush: async () => {
        startFlush()
        await gate
      }
    }))
    const resource = documents.getResource('source.ts')!
    await resource.commit('durable unsaved draft', { allowInvalid: true })
    await recovery.checkpoint()
    expect(store.save).toHaveBeenCalledOnce()
    await resource.commit('new edit awaiting checkpoint', { allowInvalid: true })
    blockFlush = true
    const pending = recovery.checkpoint()
    await started
    const places = vi.spyOn(documents.tabState, 'openPlaces')
    window.dispatchEvent(new Event('pagehide'))
    expect(places).toHaveBeenCalledOnce()
    expect(documents.resources.list()).toEqual([])
    finishFlush()
    await pending
    await flushPromises()
    expect(store.save).toHaveBeenCalledOnce()
    expect(store.snapshot()?.drafts).toEqual([
      {
        kind: 'text',
        path: 'source.ts',
        source: 'durable unsaved draft',
        baseline: 'original project source'
      }
    ])
  } finally {
    finishFlush()
    wrapper.unmount()
    await documents.tabHost.clear()
    await documents.dispose()
  }
})
