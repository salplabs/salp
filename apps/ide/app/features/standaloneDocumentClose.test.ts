import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { Lifetime, createLifetime } from '~/runtime/owner'
import { createSignal } from '@solidjs/signals'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useIdeDocumentPersistence } from '~/composables/useIdeDocumentPersistence'
import { createOpenedFileStore } from '~/utils/openedFiles'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'

const fixtures: Array<{ documents: ReturnType<typeof useIdeWorkspace>; scope: Lifetime }> = []
const toastAdd = vi.hoisted(() => vi.fn())
vi.mock('~/composables/useToast', () => ({ useToast: () => ({ add: toastAdd }) }))
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.scope.dispose()
    await fixture.documents.clear()
  }
  vi.unstubAllGlobals()
  toastAdd.mockClear()
})

function setup(count = 1) {
  const documents = useIdeWorkspace()
  const scope = createLifetime()
  fixtures.push({ documents, scope })
  const files = createOpenedFileStore()
  const hosts = Array.from({ length: count }, (_, index) => {
    let disk = JSON.stringify({ saved: index })
    const read = vi.fn(async () => new TextEncoder().encode(disk))
    const write = vi.fn(async (bytes: Uint8Array) => {
      disk = new TextDecoder().decode(bytes)
    })
    const path = files.add({ id: `original-${index}`, name: 'custom.json', read, write })
    return { path, read, write, source: () => disk }
  })
  documents.resources.bindServices({
    readExternalText: files.readText,
    saveText: async (path, content) => {
      await files.writeText(path, content)
      return true
    }
  })
  const tabs = hosts.map(
    host => documents.open({ path: host.path, content: host.source(), preview: false }).tab
  )
  for (const tab of tabs.slice(1)) documents.tabGroups.merge(tab.id, tabs[0]!.id)
  const closeFile = vi.fn(async (id: string) => {
    documents.closeTab(id)
    await documents.tabHost.close(id)
  })
  const saveTabs = vi.fn((ids: readonly string[]) => documents.tabHost.saveTabs(ids))
  const discardTabs = vi.fn((ids: readonly string[]) => documents.tabHost.discardTabs(ids))
  const afterCloseDecision = vi.fn(async () => {})
  const persistence = scope.run(() =>
    useIdeDocumentPersistence({
      writeFile: (_path, operation) => operation(),
      workspace: createTestProjectWorkspace(null) as never,
      documents: documents as never,
      editor: createSignal({
        closeFile,
        saveTabs,
        discardTabs,
        dirtyCloseFiles: (ids: readonly string[]) => documents.tabHost.dirtyCloseFiles(ids)
      })[0],
      captureFileChangeNotifications: () => vi.fn(async () => {}),
      emitAssetChange: vi.fn(),
      scheduleWatchBuild: vi.fn(),
      markProjectIndexDirty: vi.fn(),
      refreshProjectContext: vi.fn(async () => {}),
      afterCloseDecision
    })
  )!
  const dirty = async () => {
    for (const [index, host] of hosts.entries()) {
      await documents.getResource(host.path)!.commit(JSON.stringify({ draft: index }))
    }
  }
  const request = () =>
    persistence.onRequestCloseMany(tabs.map(tab => ({ id: tab.id, path: tab.path, dirty: true })))
  return {
    documents,
    hosts,
    tabs,
    closeFile,
    saveTabs,
    discardTabs,
    afterCloseDecision,
    persistence,
    dirty,
    request
  }
}

describe('standalone unsaved file close', () => {
  it.each([
    { decision: 'save', count: 1 },
    { decision: 'discard', count: 1 },
    { decision: 'save', count: 2 },
    { decision: 'discard', count: 2 }
  ] as const)(
    'completes $decision for $count original files without a project',
    async ({ decision, count }) => {
      const f = setup(count)
      await f.dirty()
      f.request()
      await vi.waitFor(() => expect(f.persistence.closeConfirmCount()).toBe(count))
      expect(f.persistence.closeConfirmOpen()).toBe(true)
      if (decision === 'save') await f.persistence.saveAndCloseConfirm()
      else await f.persistence.discardAndCloseConfirm()
      expect(f.closeFile).toHaveBeenCalledTimes(count)
      expect(f.documents.tabs()).toHaveLength(0)
      expect(f.persistence.closeConfirmOpen()).toBe(false)
      expect(f.persistence.closeConfirmPayload()).toBeNull()
      expect(f.persistence.closeConfirmBusy()).toBe(false)
      expect(f.persistence.closeConfirmFiles()).toEqual([])
      expect(f.afterCloseDecision).toHaveBeenCalledOnce()
      for (const [index, host] of f.hosts.entries()) {
        expect(host.source()).toBe(
          JSON.stringify({ [decision === 'save' ? 'draft' : 'saved']: index })
        )
        expect(host.write).toHaveBeenCalledTimes(decision === 'save' ? 1 : 0)
      }
      expect(toastAdd).not.toHaveBeenCalled()
    }
  )

  it('closes a file that was deleted outside when its edits are discarded', async () => {
    const f = setup(2)
    await f.dirty()
    f.hosts[0]!.read.mockRejectedValue(new DOMException('No such file', 'NotFoundError'))
    const { resources } = f.documents
    const deleted = f.documents.getResource(f.hosts[0]!.path)!
    // Revert keeps the edits, because they are all that is left of the file.
    expect(await deleted.revert()).toBe(false)
    expect(deleted.dirty.value).toBe(true)

    f.request()
    await vi.waitFor(() => expect(f.persistence.closeConfirmOpen()).toBe(true))
    await f.persistence.discardAndCloseConfirm()
    expect(f.documents.tabs()).toHaveLength(0)
    expect(f.persistence.closeConfirmOpen()).toBe(false)
    expect(resources.forPath(f.hosts[0]!.path)).toEqual([])
    expect(f.hosts[0]!.write).not.toHaveBeenCalled()
  })

  it('keeps the original dirty file open after write rejection and retries its save', async () => {
    const f = setup()
    f.hosts[0]!.write.mockRejectedValueOnce(
      new DOMException('Write permission denied', 'NotAllowedError')
    )
    await f.dirty()
    f.request()
    await vi.waitFor(() => expect(f.persistence.closeConfirmOpen()).toBe(true))
    await f.persistence.saveAndCloseConfirm()
    expect(f.closeFile).not.toHaveBeenCalled()
    expect(f.documents.getResource(f.hosts[0]!.path)?.dirty.value).toBe(true)
    expect(f.hosts[0]!.source()).toBe('{"saved":0}')
    expect(f.persistence.closeConfirmOpen()).toBe(true)
    expect(f.persistence.closeConfirmBusy()).toBe(false)
    expect(f.afterCloseDecision).not.toHaveBeenCalled()
    await f.persistence.saveAndCloseConfirm()
    expect(f.hosts[0]!.source()).toBe('{"draft":0}')
    expect(f.closeFile).toHaveBeenCalledOnce()
    expect(f.persistence.closeConfirmOpen()).toBe(false)
  })

  it.each(['save', 'discard'] as const)(
    'does not close a retained tab after its activation resets during %s',
    async decision => {
      const f = setup()
      let finish!: (saved: boolean) => void
      const gate = new Promise<boolean>(resolve => {
        finish = resolve
      })
      const persist = decision === 'save' ? f.saveTabs : f.discardTabs
      persist.mockReturnValueOnce(gate)
      await f.dirty()
      f.request()
      await vi.waitFor(() => expect(f.persistence.closeConfirmOpen()).toBe(true))
      const closing =
        decision === 'save'
          ? f.persistence.saveAndCloseConfirm()
          : f.persistence.discardAndCloseConfirm()
      await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce())
      // The operation must capture controller generation, not only project or tab identity.
      f.documents.controller.reset()
      finish(true)
      await closing
      expect(f.closeFile).not.toHaveBeenCalled()
      expect(f.documents.tabs()).toHaveLength(1)
      expect(f.afterCloseDecision).not.toHaveBeenCalled()
      expect(f.persistence.closeConfirmBusy()).toBe(false)
      expect(toastAdd).not.toHaveBeenCalled()
    }
  )
})
