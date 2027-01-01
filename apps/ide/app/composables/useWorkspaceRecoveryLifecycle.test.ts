// @vitest-environment jsdom
import { createLifetime } from '~/runtime/owner'
import { createSignal, onCleanup } from '@solidjs/signals'
import { storedSnapshot } from '../../test/recoverySnapshot'
import { mountOwner, flushPromises } from '../../test/owner'

import { expect, it, vi } from 'vitest'
import type { OpenedProject } from '@salplabs/ide-runtime/browser/shell'
import { createIdeDocuments } from './useIdeDocuments'
import { useWorkspaceRecovery } from './useWorkspaceRecovery'
import { configureIdeFeatureEditors } from '~/workbench/editor/ideComposition'
import type {
  CapturedSnapshot,
  WorkspaceRecoverySnapshot
} from '~/workbench/editor/workspaceRecovery'

it('preserves the last durable drafts when child teardown races a queued checkpoint', async () => {
  const documents = createIdeDocuments()
  const registration = configureIdeFeatureEditors(documents.tabHost)
  const readText = async () => 'original project source'
  documents.configureDocuments({ readExternalText: readText })
  documents.tabHost.configureServices({ readText, readExternalText: readText })
  const [project] = createSignal({
    id: 'project',
    origin: 'native',
    locationKey: '/project',
    fs: { readText }
  } as unknown as OpenedProject)
  let snapshot: WorkspaceRecoverySnapshot | null = null
  const save = vi.fn(async (value: CapturedSnapshot) => {
    snapshot = storedSnapshot(value)
  })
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
      project,
      publishBinary: vi.fn(),
      report: vi.fn(),
      store: { load: async () => null, save },
      flushEditors: async () => {
        if (blockFlush) {
          startFlush()
          await gate
        }
      }
    })
    const child = createLifetime()
    child.run(() => onCleanup(() => documents.resources.clear()))
  })
  try {
    await recovery.open(project())
    documents.open({ path: 'source.ts', content: await readText(), preview: false })
    const resource = documents.getResource('source.ts')!
    await resource.commit('durable unsaved draft', { allowInvalid: true })
    await recovery.checkpoint()
    expect(save).toHaveBeenCalledOnce()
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
    expect(save).toHaveBeenCalledOnce()
    expect((snapshot as WorkspaceRecoverySnapshot | null)?.drafts).toEqual([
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
    await registration.close()
    await documents.dispose()
  }
})
