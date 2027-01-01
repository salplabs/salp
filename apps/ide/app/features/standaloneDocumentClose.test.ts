import { editorCatalog } from '../../test/editors'
import { editorServices } from '../../test/editorServices'
import { createDocumentServices } from '../../test/documentServices'
import { savesText } from '../../test/savedFiles'
import { createProjectLifetime } from '~/project/projectOperation'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'
import { Lifetime, createLifetime } from '~/shared/owner'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createOpenedFileStore } from '~/files/openedFiles'
import { useIdeWorkspace } from '../../test/workspace'

const fixtures: Array<{ documents: ReturnType<typeof useIdeWorkspace>; scope: Lifetime }> = []
const toastAdd = vi.hoisted(() => vi.fn())
vi.mock('~/shell/notifications/useToast', () => ({ useToast: () => ({ add: toastAdd }) }))
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) {
    fixture.scope.dispose()
    await fixture.documents.disposeActivation()
  }
  vi.unstubAllGlobals()
  toastAdd.mockClear()
})

function setup(count = 1) {
  const documents = useIdeWorkspace()
  const scope = createLifetime()
  fixtures.push({ documents, scope })
  const files = createOpenedFileStore(editorCatalog().tabs)
  const hosts = Array.from({ length: count }, (_, index) => {
    let disk = JSON.stringify({ saved: index })
    const read = vi.fn(async () => new TextEncoder().encode(disk))
    const write = vi.fn(async (bytes: Uint8Array) => {
      disk = new TextDecoder().decode(bytes)
    })
    const path = files.add({ id: `original-${index}`, name: 'custom.json', read, write })
    return { path, read, write, source: () => disk }
  })
  documents.resources.bindServices(
    editorServices({
      readExternalText: files.readText,
      saveText: savesText(async (path, content) => {
        await files.writeText(path, content)
        return true
      })
    })
  )
  const tabs = hosts.map(
    host => documents.open({ path: host.path, content: host.source(), preview: false }).tab
  )
  for (const tab of tabs.slice(1)) documents.tabGroups.merge(tab.id, tabs[0]!.id)
  const closeFile = vi.fn(async (id: string) => {
    documents.closeTab(id)
    await documents.tabHost.close(id)
  })
  const saveTabs = vi.spyOn(documents.unsavedWork, 'saveTabs')
  const discardTabs = vi.spyOn(documents.unsavedWork, 'discardTabs')
  const workspace = createTestProjectWorkspace(null)
  const afterAnswer = vi.fn(async () => {})
  const editor = {
    closeFile,
    inputsNow: () => new Map(),
    flushTab: async () => {},
    formatForSave: async () => false
  }
  const { closing } = scope.run(() =>
    createDocumentServices({
      lifetime: createProjectLifetime(workspace, documents as never),
      documents: documents as never,
      editor: () => editor,
      recovery: { checkpoint: afterAnswer }
    })
  )!
  const dirty = async () => {
    for (const [index, host] of hosts.entries()) {
      await documents.getResource(host.path)!.commit(JSON.stringify({ draft: index }))
    }
  }
  const request = () => closing.request(tabs.map(tab => tab.id))
  return {
    documents,
    hosts,
    tabs,
    closeFile,
    saveTabs,
    discardTabs,
    afterAnswer,
    closing,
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
      await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(count))
      expect(f.closing.question()).not.toBeNull()
      if (decision === 'save') await f.closing.answer('save')
      else await f.closing.answer('discard')
      expect(f.closeFile).toHaveBeenCalledTimes(count)
      expect(f.documents.tabs()).toHaveLength(0)
      expect(f.closing.question()).toBeNull()
      expect(f.afterAnswer).toHaveBeenCalledOnce()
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
    await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
    await f.closing.answer('discard')
    expect(f.documents.tabs()).toHaveLength(0)
    expect(f.closing.question()).toBeNull()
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
    await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
    await f.closing.answer('save')
    expect(f.closeFile).not.toHaveBeenCalled()
    expect(f.documents.getResource(f.hosts[0]!.path)?.dirty.value).toBe(true)
    expect(f.hosts[0]!.source()).toBe('{"saved":0}')
    expect(f.closing.question()).not.toBeNull()
    expect(f.closing.question()?.isBusy).not.toBe(true)
    expect(f.afterAnswer).not.toHaveBeenCalled()
    await f.closing.answer('save')
    expect(f.hosts[0]!.source()).toBe('{"draft":0}')
    expect(f.closeFile).toHaveBeenCalledOnce()
    expect(f.closing.question()).toBeNull()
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
      await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
      const closing = decision === 'save' ? f.closing.answer('save') : f.closing.answer('discard')
      await vi.waitFor(() => expect(persist).toHaveBeenCalledOnce())
      // The operation must capture controller generation, not only project or tab identity.
      f.documents.startProject(null)
      finish(true)
      await closing
      expect(f.closeFile).not.toHaveBeenCalled()
      expect(f.documents.tabs()).toHaveLength(1)
      expect(f.afterAnswer).not.toHaveBeenCalled()
      expect(f.closing.question()?.isBusy).not.toBe(true)
      expect(toastAdd).not.toHaveBeenCalled()
    }
  )
})
