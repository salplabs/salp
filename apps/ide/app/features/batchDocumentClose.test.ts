import { editorServices } from '../../test/editorServices'
import { createDocumentServices } from '../../test/documentServices'
import { savesText } from '../../test/savedFiles'
import { createProjectLifetime } from '~/project/projectOperation'
import { createLifetime } from '~/shared/owner'
import { whenSettled } from '~/shared/settled'
import { createTestProjectWorkspace } from '../../test/projectWorkspace'

import { afterEach, describe, expect, it, vi } from 'vitest'
import { useIdeWorkspace } from '~/workbench/editor/useIdeWorkspace'

const workspaces: ReturnType<typeof useIdeWorkspace>[] = []
const owners: ReturnType<typeof createLifetime>[] = []
const add = vi.hoisted(() => vi.fn())
vi.mock('~/shell/notifications/useToast', () => ({ useToast: () => ({ add }) }))
afterEach(async () => {
  for (const owner of owners.splice(0)) owner.dispose()
  for (const workspace of workspaces.splice(0)) await workspace.disposeActivation()
  vi.unstubAllGlobals()
  add.mockClear()
})

function setup() {
  const documents = useIdeWorkspace()
  workspaces.push(documents)
  const disk = new Map<string, string>()
  const write = vi.fn(async (path: string, source: string) => {
    disk.set(path, source)
    return true
  })
  documents.resources.bindServices(
    editorServices({
      readExternalText: async path => disk.get(path)!,
      saveText: savesText(write)
    })
  )
  const tabs = ['a.json', 'b.json', 'clean.json'].map(path => {
    disk.set(path, '{}')
    return documents.open({ path, content: '{}', preview: false }).tab
  })
  documents.tabGroups.merge(tabs[0]!.id, tabs[1]!.id)
  documents.tabGroups.merge(tabs[2]!.id, tabs[1]!.id)
  const groupId = documents.tabGroups.groupForTab(tabs[0]!.id)!.id
  const closeFile = vi.fn(async (id: string) => {
    documents.closeTab(id)
    await documents.tabHost.close(id)
  })
  const flushTab = vi.fn(async () => {})
  const { saveTabs: saves, discardTabs: discards } = documents.unsavedWork
  const saveTabs = vi.spyOn(documents.unsavedWork, 'saveTabs')
  const discardTabs = vi.spyOn(documents.unsavedWork, 'discardTabs')
  const formatForSave = vi.fn(async (_path: string) => false)
  const workspace = createTestProjectWorkspace({
    id: 'batch-close',
    fs: { readText: async (path: string) => disk.get(path) },
    session: { applyChanges: vi.fn(async () => {}) }
  } as never)
  const owner = createLifetime()
  owners.push(owner)
  const editor = {
    closeFile,
    inputsNow: () => new Map(),
    flushTab,
    formatForSave
  }
  const { closing } = owner.run(() =>
    createDocumentServices({
      lifetime: createProjectLifetime(workspace, documents as never),
      documents: documents as never,
      editor: () => editor
    })
  )
  const request = () => closing.request(tabs.map(tab => tab.id))
  const dirty = async (index: number) =>
    documents.getResource(tabs[index]!.path)!.commit('{"draft":true}')
  return {
    documents,
    tabs,
    disk,
    write,
    groupId,
    closeFile,
    flushTab,
    saveTabs,
    discardTabs,
    saves,
    discards,
    formatForSave,
    closing,
    request,
    dirty
  }
}

describe('aggregate unsaved group close', () => {
  it('keeps the active editor mounted until the other closing members are disposed', async () => {
    const f = setup()
    const pane = f.documents.groupStore.getFocusedGroupId()
    const survivor = f.documents.open({ path: 'keep.json', content: '{}', preview: false }).tab
    f.documents.setActiveTab(pane, f.tabs[0]!.id)
    const activeAfterClose: Array<string | null | undefined> = []
    f.closeFile.mockImplementation(async id => {
      f.documents.closeTab(id)
      activeAfterClose.push(f.documents.groupStore.getGroup(pane)?.activeTabId)
      await f.documents.tabHost.close(id)
    })
    f.request()
    await vi.waitFor(() => expect(f.documents.tabs()).toHaveLength(1))
    expect(f.closeFile.mock.calls.map(([id]) => id)).toEqual([
      f.tabs[1]!.id,
      f.tabs[2]!.id,
      f.tabs[0]!.id
    ])
    expect(activeAfterClose).toEqual([f.tabs[0]!.id, f.tabs[0]!.id, survivor.id])
  })

  it('flushes all members before counting and Cancel keeps even clean members in their group', async () => {
    const f = setup()
    f.flushTab.mockImplementationOnce(async () => {
      await f.dirty(0)
    })
    f.flushTab.mockImplementationOnce(async () => {
      await f.dirty(1)
    })
    f.request()
    await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
    expect(f.flushTab).toHaveBeenCalledTimes(3)
    expect(f.closing.question()?.files).toHaveLength(2)
    expect(f.closing.question()!.files.toSorted()).toEqual(['a.json', 'b.json'])
    expect(f.closeFile).not.toHaveBeenCalled()
    expect(f.documents.tabGroups.get(f.groupId)?.tabIds).toHaveLength(3)
    f.closing.answer('cancel')
    await whenSettled()
    expect(f.closing.question()).toBeNull()
    expect(f.documents.tabs()).toHaveLength(3)
    expect(f.documents.tabGroups.get(f.groupId)?.tabIds).toHaveLength(3)
    expect(f.documents.getResource('a.json')?.dirty.value).toBe(true)
  })

  it.each(['save', 'discard'] as const)(
    'applies one %s decision to the entire batch before any tab closes',
    async decision => {
      const f = setup()
      await f.dirty(0)
      await f.dirty(1)
      f.request()
      await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(2))
      const port = decision === 'save' ? f.saveTabs : f.discardTabs
      let finish!: () => void
      const gate = new Promise<void>(resolve => {
        finish = resolve
      })
      const actual = (decision === 'save' ? f.saves : f.discards).bind(f.documents.unsavedWork)
      port.mockImplementationOnce(async ids => {
        await gate
        return actual(ids)
      })
      const pending = decision === 'save' ? f.closing.answer('save') : f.closing.answer('discard')
      await vi.waitFor(() => expect(port).toHaveBeenCalledOnce())
      expect(f.closeFile).not.toHaveBeenCalled()
      expect(f.documents.tabGroups.get(f.groupId)?.tabIds).toHaveLength(3)
      finish()
      await pending
      expect(f.closeFile).toHaveBeenCalledTimes(3)
      expect(f.documents.tabs()).toHaveLength(0)
      expect(f.closing.question()).toBeNull()
      expect(f.disk.get('a.json')).toBe(decision === 'save' ? '{"draft":true}' : '{}')
      expect(f.write).toHaveBeenCalledTimes(decision === 'save' ? 2 : 0)
    }
  )

  it.each(['before', 'while'])(
    'asks again about an edit made %s the others are discarded',
    async when => {
      const f = setup()
      await f.dirty(0)
      f.request()
      await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
      expect(f.closing.question()?.files).toEqual(['a.json'])
      if (when === 'before') f.flushTab.mockImplementationOnce(async () => void (await f.dirty(1)))
      else
        f.discardTabs.mockImplementationOnce(async ids => {
          const discarded = await f.discards.call(f.documents.unsavedWork, ids)
          await f.dirty(1)
          return discarded
        })
      await f.closing.answer('discard')
      expect(f.documents.tabs()).toHaveLength(3)
      expect(f.documents.getResource('b.json')!.snapshot().dirty).toBe(true)
      expect(f.closing.question()).not.toBeNull()
      expect(f.closing.question()?.files).toContain('b.json')
      await f.closing.answer('discard')
      expect(f.documents.tabs()).toHaveLength(0)
      expect(f.write).not.toHaveBeenCalled()
    }
  )

  it('applies format-on-save to dirty members when the dialog saves', async () => {
    const f = setup()
    await f.dirty(0)
    f.formatForSave.mockImplementation(async path => {
      f.documents.getResource(path)!.commit('{ "draft": true }')
      return true
    })
    f.request()
    await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(1))
    await f.closing.answer('save')
    expect(f.formatForSave.mock.calls).toEqual([['a.json']])
    expect(f.formatForSave.mock.invocationCallOrder[0]).toBeLessThan(
      f.saveTabs.mock.invocationCallOrder[0]!
    )
    expect(f.disk.get('a.json')).toBe('{ "draft": true }')
    expect(f.documents.tabs()).toHaveLength(0)
  })

  it('formats every dirty member before saving any, and saves the ones that do not format', async () => {
    const f = setup()
    await f.dirty(0)
    await f.dirty(1)
    f.formatForSave.mockImplementation(async path => {
      expect(f.write).not.toHaveBeenCalled()
      if (path !== 'a.json') return false
      f.documents.getResource(path)!.commit('{ "draft": true }')
      return true
    })
    f.request()
    await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(2))
    await f.closing.answer('save')
    expect(f.formatForSave.mock.calls.flat().sort()).toEqual(['a.json', 'b.json'])
    expect(f.disk.get('a.json')).toBe('{ "draft": true }')
    expect(f.disk.get('b.json')).toBe('{"draft":true}')
    expect(f.documents.tabs()).toHaveLength(0)
  })

  it('keeps the batch open and unsavable twice while a format is still running', async () => {
    const f = setup()
    await f.dirty(0)
    let finish!: (formatted: boolean) => void
    f.formatForSave.mockImplementationOnce(() => new Promise(resolve => (finish = resolve)))
    f.request()
    await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(1))
    const pending = f.closing.answer('save')
    await vi.waitFor(() => expect(f.formatForSave).toHaveBeenCalledOnce())
    f.closing.answer('cancel')
    await f.closing.answer('save')
    expect(f.closeFile).not.toHaveBeenCalled()
    expect(f.saveTabs).not.toHaveBeenCalled()
    finish(false)
    await pending
    expect(f.formatForSave).toHaveBeenCalledOnce()
    expect(f.saveTabs).toHaveBeenCalledOnce()
    expect(f.documents.tabs()).toHaveLength(0)
  })

  it('does not format when the dialog discards', async () => {
    const f = setup()
    await f.dirty(0)
    f.request()
    await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(1))
    await f.closing.answer('discard')
    expect(f.formatForSave).not.toHaveBeenCalled()
  })

  it('keeps the complete group open after a partial save failure and allows retry', async () => {
    const f = setup()
    await f.dirty(0)
    await f.dirty(1)
    f.write
      .mockImplementationOnce(async (path, source) => {
        f.disk.set(path, source)
        return true
      })
      .mockRejectedValueOnce(new Error('Disk full'))
    f.request()
    await vi.waitFor(() => expect(f.closing.question()?.files).toHaveLength(2))
    await f.closing.answer('save')
    expect(f.closeFile).not.toHaveBeenCalled()
    expect(f.documents.tabGroups.get(f.groupId)?.tabIds).toHaveLength(3)
    expect(f.closing.question()).not.toBeNull()
    expect(f.closing.question()?.files).toHaveLength(1)
    expect(f.documents.resources.list().some(resource => resource.dirty.value)).toBe(true)
    await f.closing.answer('save')
    expect(f.documents.tabs()).toHaveLength(0)
    expect(f.closing.question()).toBeNull()
  })

  it('excludes a dirty shared file kept in another pane and never discards that sibling draft', async () => {
    const f = setup()
    await f.dirty(0)
    await f.dirty(1)
    const home = f.documents.snapshot().focusedGroupId
    const other = f.documents.createGroupBeside(home, 'after')!
    const sibling = f.documents.open({
      path: 'a.json',
      content: '{}',
      preview: false,
      reuseAcrossGroups: false
    }).tab
    f.documents.focusGroup(home)
    f.request()
    await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
    expect(f.closing.question()?.files).toEqual(['b.json'])
    await f.closing.answer('discard')
    expect(f.documents.tabs().map(tab => tab.id)).toEqual([sibling.id])
    expect(f.documents.groupStore.getGroup(other)?.tabIds).toEqual([sibling.id])
    expect(f.documents.getResource('a.json')?.source.value).toBe('{"draft":true}')
    expect(f.documents.getResource('a.json')?.dirty.value).toBe(true)
  })

  it('counts one shared canonical file once when all of its views close in the same batch', async () => {
    const f = setup()
    await f.dirty(0)
    const home = f.documents.snapshot().focusedGroupId
    f.documents.createGroupBeside(home, 'after')
    const duplicate = f.documents.open({
      path: 'a.json',
      content: '{}',
      preview: false,
      reuseAcrossGroups: false
    }).tab
    f.documents.tabGroups.merge(duplicate.id, f.tabs[0]!.id)
    const members = f.documents.tabGroups.memberTabIds(f.tabs[0]!.id)
    const resource = f.documents.getResource('a.json')!
    const discard = vi.spyOn(resource, 'discard')
    f.closing.request(members)
    await vi.waitFor(() => expect(f.closing.question()).not.toBeNull())
    expect(f.closing.question()?.files).toEqual(['a.json'])
    expect(f.closing.question()?.files).toHaveLength(1)
    await f.closing.answer('discard')
    expect(discard).toHaveBeenCalledOnce()
    expect(f.documents.tabs()).toHaveLength(0)
  })

  it.each(['discard', 'cancel'] as const)(
    'keeps a request that comes while the dialog is open until the answer: %s',
    async choice => {
      const f = setup()
      const notes = f.documents.open({ path: 'notes.json', content: '{}', preview: false }).tab
      await f.dirty(0)
      f.request()
      await vi.waitFor(() => expect(f.closing.question()?.files).toEqual(['a.json']))
      f.closing.request([notes.id])
      await whenSettled()
      expect(f.documents.tabs()).toHaveLength(4)
      await f.closing.answer(choice)
      if (choice === 'discard') await vi.waitFor(() => expect(f.documents.tabs()).toEqual([]))
      else {
        // Cancelling the dialog keeps all tabs.
        await whenSettled()
        expect(f.documents.tabs()).toHaveLength(4)
      }
      expect(f.closing.question()).toBeNull()
    }
  )
})
